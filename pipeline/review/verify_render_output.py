#!/usr/bin/env python3
"""成片一致性审查（2026-11-01）——手机端审核定稿 ↔ 最终成片 必须一致

为什么存在：手机审核的价值 = 「听到的就是成片」。但 finalCuts → 工程构建 →
渲染导出每一环都可能漂（实测 2026-11-01 一天内连出三案：吞词、工程复用污染、
偏差 145s 照常交付）。脚本算法覆盖不了的个案，审查报告落盘
3_审核/成片一致性审查.json，交执行 Agent 检查修复后 --force 重跑。

审查内容：
  1) 时长：成片时长 vs 定稿 keeps 总时长（±0.35s，帧对齐的正常波动 <0.2s）
  2) 逐段音频对齐：每个 keep 的源音频能量包络，在成片预期位置 ±0.6s 内
     搜最佳匹配（包络相关对 denoise/enhance/loudness 滤镜鲁棒——波形级
     互相关在 denoise(85) 下会失效，实测教训）
  3) 全片人声扫描：每 10s 窗最大能量 ≥ -26dB（BGM 单独约 -30dB，
     人声+BGM ≥ -20dB；无人声 = 片段丢失/错位）

退出码：0 一致（可交付）· 3 不一致（禁止交付）
"""
import argparse
import json
import math
import os
import subprocess
import sys
import tempfile
import wave

ENV_WIN = 800          # 16kHz 下 800 采样 = 50ms 包络步长
ENV_SEC = ENV_WIN / 16000.0
DUR_TOL = 0.35         # 时长容差（帧对齐实测最大 ~0.2s）
CORR_FAIL = 0.35       # 包络相关低于此 = 该段错位/丢失
CORR_WARN = 0.60       # 低于此记警告（Agent 留意）
SEARCH_SEC = 0.6       # 预期位置 ±0.6s 内搜最佳对齐
MIN_OVERLAP = 0.6      # 末段允许只比对部分重叠（见 best_align 注释）
VOICE_DB = -26.0       # 10s 窗最大能量低于此 = 无人声


def log(msg):
    print(msg, flush=True)


def extract_wav(path, tmpdir, tag):
    out = os.path.join(tmpdir, tag + ".wav")
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", path,
         "-map", "0:a", "-ar", "16000", "-ac", "1", out],
        check=True)
    w = wave.open(out)
    n = w.getnframes()
    d = w.readframes(n)
    w.close()
    import numpy as np
    return np.frombuffer(d, dtype=np.int16).astype(np.float64) / 32768.0


def envelope(x):
    import numpy as np
    n = len(x) // ENV_WIN
    if n == 0:
        return np.zeros(1)
    return np.sqrt((x[:n * ENV_WIN].reshape(n, ENV_WIN) ** 2).mean(axis=1) + 1e-12)


def best_align(qe, hay, center_idx, search_steps, min_overlap=MIN_OVERLAP):
    """在 hay 的 center_idx±search_steps 内找包络最佳匹配，返回 (offset_idx, corr)

    2026-11-11 修：原实现要求整段 qe 完整落在 hay 里（`hi = len(hay)-len(q)`），
    而**最后一段永远做不到**——成片音频流比名义时长短一点（AAC 尾包/包络取整，
    实测 119.09s 的片子音频只有 119.00s），于是末段的搜索窗口上界被顶到真实位置之前
    ~0.2s，只能拿错位窗口算相关，稳定误判成「错位」。
    （2026-11-11 实测：末段同位直接相关 0.891，审查器却报 0.259 → 整条片被判 fail。）

    改为：允许部分重叠（重叠至少 min_overlap×len(qe)），相关度在重叠区间上算。
    尾段截断是常态，不是错位；真错位仍然会被抓住（对不上就是低相关）。
    """
    import numpy as np
    n = len(qe)
    if n < 3:
        return 0, -1.0
    need = max(3, int(round(n * min_overlap)))
    best = (0, -2.0)
    lo = max(0, center_idx - search_steps)
    # 起点最多到「还能留出 need 帧重叠」的位置，末段因此能滑到真实起点
    hi = min(max(len(hay) - need, 0), center_idx + search_steps)
    for off in range(lo, hi + 1):
        m = min(n, len(hay) - off)
        if m < need:
            continue
        q = qe[:m] - np.mean(qe[:m])
        qn = math.sqrt(float(np.sum(q ** 2)))
        if qn <= 0:
            continue
        s = hay[off:off + m]
        s = s - np.mean(s)
        d = math.sqrt(float(np.sum(s ** 2))) * qn
        if d <= 0:
            continue
        c = float(np.sum(s * q)) / d
        if c > best[1]:
            best = (off, c)
    return best


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ws", required=True, help="剪口播工作区")
    ap.add_argument("--video", required=True, help="成片 mp4")
    ap.add_argument("--report", default=None, help="审查报告 JSON 输出路径")
    ap.add_argument("--simulate-offset", type=float, default=0.0,
                    help="[测试用] 给预期输出位置加偏移，验证审查能抓住错位")
    args = ap.parse_args()

    import numpy as np
    fin = os.path.join(args.ws, "3_审核", "subtitles_final.json")
    if not os.path.exists(fin):
        log("❌ 缺 3_审核/subtitles_final.json（定稿 keeps）")
        sys.exit(3)
    data = json.load(open(fin))
    keeps = [(k["start"], k["end"]) for k in (data.get("keeps") or [])]
    if not keeps:
        log("❌ 定稿 keeps 为空")
        sys.exit(3)
    total_keep = sum(e - s for s, e in keeps)

    report = {
        "checkedAt": __import__("datetime").datetime.now().isoformat(timespec="seconds"),
        "video": args.video,
        "totalKeep": round(total_keep, 3),
        "keepsTotal": len(keeps),
        "simulateOffset": args.simulate_offset,
        "fails": [], "warns": [], "silentWindows": [],
    }

    with tempfile.TemporaryDirectory() as td:
        # 1) 时长
        probe = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", args.video],
            capture_output=True, text=True)
        try:
            dur = float(probe.stdout.strip())
        except ValueError:
            log("❌ 成片时长读不出来（ffprobe 失败）")
            sys.exit(3)
        report["duration"] = round(dur, 3)
        drift = dur - total_keep
        report["drift"] = round(drift, 3)
        if abs(drift) > DUR_TOL:
            report["fails"].append(
                f"成片时长 {dur:.2f}s vs 定稿 keeps {total_keep:.2f}s，偏差 {drift:+.2f}s（>{DUR_TOL}s）")

        # 2) 逐段包络对齐
        src = envelope(extract_wav(os.path.join(args.ws, "3_审核", "audio.mp3"), td, "src"))
        out = envelope(extract_wav(args.video, td, "out"))
        acc = 0.0
        min_corr = 1.0
        for i, (s0, s1) in enumerate(keeps):
            qe = src[int(round(s0 / ENV_SEC)):int(round(s1 / ENV_SEC))]
            if len(qe) < 3:
                continue
            expected = acc + args.simulate_offset
            center = int(round(expected / ENV_SEC))
            off, c = best_align(qe, out, center, int(SEARCH_SEC / ENV_SEC))
            best_pos = off * ENV_SEC
            off_vs_expect = best_pos - expected
            min_corr = min(min_corr, c)
            entry = {"i": i, "src": [round(s0, 2), round(s1, 2)],
                     "expectedOut": round(expected, 2), "bestOut": round(best_pos, 2),
                     "corr": round(c, 3)}
            ov = min(len(qe), len(out) - off)
            if ov < len(qe):
                # 末段被成片音频末尾截断（AAC 尾包），属正常；留痕便于事后区分「截断」和「错位」
                entry["overlap"] = round(ov / float(len(qe)), 2)
            if c < CORR_FAIL:
                report["fails"].append(entry)
            elif c < CORR_WARN:
                report["warns"].append(entry)
            acc += s1 - s0
        report["keepsChecked"] = sum(1 for s, e in keeps if e - s >= 0.15)
        report["minCorr"] = round(min_corr, 3)

        # 3) 全片人声扫描（只扫 keeps 覆盖的输出区间）
        win_steps = int(round(10.0 / ENV_SEC))
        usable = min(len(out), int(round((total_keep + 1.0) / ENV_SEC)))
        for w0 in range(0, usable, win_steps):
            blk = out[w0:min(w0 + win_steps, usable)]
            if not len(blk):
                continue
            db = 20 * math.log10(max(float(np.max(blk)), 1e-9))
            if db < VOICE_DB:
                report["silentWindows"].append(
                    {"outSec": round(w0 * ENV_SEC, 1), "maxDb": round(db, 1)})
        if report["silentWindows"]:
            report["fails"].append(
                f"{len(report['silentWindows'])} 个 10s 窗无人声（首个 @"
                f"{report['silentWindows'][0]['outSec']}s，{report['silentWindows'][0]['maxDb']}dB）"
                "——片段丢失/错位/BGM 盖过人声")

    verdict = "pass" if not report["fails"] else "fail"
    report["verdict"] = verdict
    if args.report:
        os.makedirs(os.path.dirname(args.report), exist_ok=True)
        json.dump(report, open(args.report, "w"), ensure_ascii=False, indent=1)

    if verdict == "pass":
        log(f"✅ 一致性审查通过：时长偏差 {drift:+.2f}s · {report['keepsChecked']} 段包络相关 "
            f"最低 {min_corr:.2f} · 人声扫描正常")
        for w in report["warns"]:
            if isinstance(w, dict):
                log(f"   ⚠️ 段 {w['i']}（源 {w['src']}）相关 {w['corr']:.2f} 偏低，Agent 留意")
        sys.exit(0)

    log("❌ 成片与手机端审核定稿不一致——禁止交付：")
    for f in report["fails"]:
        if isinstance(f, str):
            log(f"   · {f}")
        else:
            log(f"   · keep#{f['i']} 源 {f['src']} 预期成片 {f['expectedOut']}s，"
                f"最佳匹配 {f['bestOut']}s，相关 {f['corr']}（<{CORR_FAIL}）")
    log("   → 执行 Agent 兜底：对照 3_审核/成片_*/concat.json 片段映射与定稿 keeps，")
    log("     排查吞词/错段/工程复用污染；修复后 --force 重跑（报告已存 "
        f"{args.report or '3_审核/成片一致性审查.json'}）")
    sys.exit(3)


if __name__ == "__main__":
    main()
