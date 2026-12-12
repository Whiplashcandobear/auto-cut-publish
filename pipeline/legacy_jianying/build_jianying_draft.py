#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""build_jianying_draft.py —— 按 finalCuts 生成「带字幕轨 + 原生美颜」的剪映 11.x 草稿

核心定位（方案 §5.9 渲染层改道后的替代实现）：
  jianying-headless 已放弃（剪映 11.5.0 锁版本 + 本机构建环境不匹配）。
  本脚本用 pyJianYingDraft-aoguai fork（支持新版剪映 10.8+/加密 draft_info.json/原生美颜），
  直接产出剪映可打开的草稿 —— 用户在剪映里【只需点一下导出】，无需任何其他操作：
    - 粗剪：视频轨按 finalCuts（删除区间 → 保留区间）分段摆放
    - 字幕：文本轨，句子文本来自「精确逐字稿」校正后的词表（script_corrections.json）
    - 美颜：原生剪映美颜参数（磨皮/美白/匀肤/清晰 + 肤色），剪映导出时由剪映引擎渲染
    - 音频：音量/淡入淡出可在草稿参数层设置（降噪/美化需上游 ffmpeg/DeepFilterNet 处理后喂入）

关键事实（2026-10-12 实测，跨会话有效）：
  - 剪映 11.6 草稿主文件是【draft_info.json】（6.0+ 改名，11.4.0 实测确认），旧名 draft_content.json 已废弃
  - 剪映 11.6 自身保存的草稿是加密的，但【明文 draft_info.json 剪映可以直接打开】（aoguai 作者在 11.4.0 实测）
  - 剪映 11.6 草稿列表注册表 root_meta_info.json 是明文 JSON；aoguai fork 保存草稿时会自动注册
  - 标准 pyJianYingDraft（GuanYixuan）模板锁 app_version 5.9.0/windows + 产出 draft_content.json → 对 11.6 不适用
  - aoguai fork 已 vendored 在 vendor/pyJianYingDraft-aoguai/（依赖 pymediainfo+imageio，setup.sh 已装 venv）

用法：
  venv_python pipeline/legacy_jianying/build_jianying_draft.py <剪口播工作区> --video <源视频> [选项]

  <剪口播工作区>: 含 1_转录/subtitles_words.json、2_分析/sentence_map.json 的目录（…/剪口播）
  --video        : 源视频（1080p 原片）
  --delete       : 删除区间，秒，可多次，如 --delete 0:2 --delete 40:42（模拟/替换 finalCuts）
  --out          : 草稿根目录（默认 <工作区>/4_剪映草稿 staging；传剪映真实草稿目录则自动注册）
  --name         : 草稿名（默认 剪口播_<日期>）
  --beauty       : 美颜参数，如 磨皮:40 美白:30（默认）；--no-beauty 关闭
  --install      : 直接生成到剪映真实草稿目录（需剪映已退出，否则不写）
"""

import argparse
import json
import os
import re
import shutil
import sys
import time
from datetime import datetime

def _find_pyjd_repo():
    """pyJianYingDraft-aoguai 仓库定位：环境变量 > 项目内 vendored（跨机器自适应，勿依赖外接盘）"""
    cands = [
        os.environ.get("PYJD_REPO"),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "vendor", "pyJianYingDraft-aoguai"),
    ]
    for c in cands:
        if c and os.path.isdir(os.path.join(c, "pyJianYingDraft")):
            return os.path.abspath(c)
    die("找不到 pyJianYingDraft-aoguai（设 PYJD_REPO 环境变量，或 vendored 在 vendor/ 下）")


PYJD_REPO = _find_pyjd_repo()
JY_DRAFTS_DIR = os.path.expanduser(
    "~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft")
JY_USER_DATA = os.path.expanduser("~/Movies/JianyingPro/User Data")
"""剪映用户数据目录——DraftFolder 的 user_data_path 参数，用于把草稿注册进
root_meta_info.json（all_draft_store）；不传则只落盘不注册，剪映列表里看不到。"""


def die(msg):
    print(f"[build_jianying_draft] 错误: {msg}", file=sys.stderr)
    sys.exit(1)


def load_json(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def snap_deletes_to_words(deletes_s, words, margin=0.05):
    """词边界保护：删除区间边界若落在某个词的音频中间，回缩到该词起点-margin，
    保证剪切边界不劈开正在读的词（安全网；真实管线的 finalCuts 本就来自静音吸附，
    但手工指定 --delete 时可防"剪掉前几个字"这类事故）。完全落在区间内的词仍会被删
    （整句删除正是本意）。"""
    spans = [(float(w["start"]), float(w["end"]))
             for w in words if not w.get("isGap") and w.get("text")]

    def snap(t):
        for ws, we in spans:
            if ws < t < we:
                return ws - margin
        return t

    out = []
    for a, b in deletes_s:
        a2, b2 = snap(a), snap(b)
        if b2 - a2 > 0.05:
            out.append((a2, b2))
    return out


def build_keeps(duration_us, deletes_s):
    """删除区间(秒) → 保留区间(μs)列表 [(start,dur), ...]"""
    deletes = sorted((int(a * 1_000_000), int(b * 1_000_000)) for a, b in deletes_s)
    keeps, cur = [], 0
    for ds, de in deletes:
        if ds > cur:
            keeps.append((cur, ds - cur))
        cur = max(cur, de)
    if cur < duration_us:
        keeps.append((cur, duration_us - cur))
    return keeps


def src_to_target(t_us, keeps):
    """源时间(μs) → 剪映时间轴时间(μs)；不在保留区间内返回 None"""
    acc = 0
    for s, d in keeps:
        if s <= t_us < s + d:
            return acc + (t_us - s)
        acc += d
    return None


def break_lines(run_words, corrections, max_len=16, avg=9):
    """字幕分行（移植 AI剪口播 skill lib/subtitles.js breakSegment 启发式）：
    总长 ≤max_len 单行；超长均分为约 avg 字/行（每行 ≤max_len）；
    不在"的地得"前断、行尾不落"的地得"；末行 <4 字并入前一行。"""
    import math
    texts = [corrections.get(str(wi), w.get("text", "")) for wi, w in run_words]
    lens = [len(t) for t in texts]
    total = sum(lens)
    if total <= max_len:
        return ["".join(texts)]

    n = max(2, round(total / avg))
    while n * max_len < total:
        n += 1
    lines, start, consumed = [], 0, 0
    for k in range(1, n):
        ideal = total * k / n - consumed
        lo = max(start + 1, start + int(ideal) - 4)
        hi = min(len(texts), start + math.ceil(ideal) + 4)
        best, best_sc = -1, float("-inf")
        for p in range(lo, hi + 1):
            row = sum(lens[start:p])
            if row < 4 or row > max_len:
                continue
            if p < len(texts) and texts[p][:1] in "的地得":
                continue  # 不在"的地得"前断
            sc = -abs(row - ideal)
            if texts[p - 1][-1:] in "的地得":
                sc -= 8  # 行尾落"的地得"扣分
            if sc > best_sc:
                best_sc, best = sc, p
        if best < 0:
            for p in range(start + 1, len(texts)):
                row = sum(lens[start:p])
                if 4 <= row <= max_len:
                    best = p
                    break
            if best < 0:
                break
        lines.append("".join(texts[start:best]))
        consumed += sum(lens[start:best])
        start = best
    tail = texts[start:]
    if tail:
        if sum(len(t) for t in tail) < 4 and lines:
            lines[-1] += "".join(tail)
        else:
            lines.append("".join(tail))
    return [l for l in lines if l]


def sentence_map_to_captions(words, sentences, corrections, keeps, min_dur_s=0.3):
    """sentence_map(词索引) + 词表 + 校正映射 → 字幕段 [{text,start_us,end_us}]

    词级保留策略：被粗剪切开的句子，只对【仍在成片里的连续词段】生成字幕
    （文本=该段实际可听到的词，时间=映射后的词时间），而不是整句丢弃——
    否则会出现"音频在、字幕没了"（跨删除点的句子）。
    """
    caps = []

    def kept_word(w):
        if w.get("isGap") or not w.get("text"):
            return False
        t0 = src_to_target(int(w["start"] * 1_000_000), keeps)
        t1 = src_to_target(int(w["end"] * 1_000_000), keeps)
        return t0 is not None and t1 is not None

    for sent in sentences:
        si, ei = sent["startIdx"], sent["endIdx"]
        # 把句子内连续保留的词分成 run（被删除点截断处断开）
        runs, run = [], []
        for wi in range(si, ei + 1):
            w = words[wi]
            if kept_word(w):
                run.append((wi, w))
            elif run:
                runs.append(run)
                run = []
        if run:
            runs.append(run)
        for run in runs:
            t0 = src_to_target(int(run[0][1]["start"] * 1_000_000), keeps)
            t1 = src_to_target(int(run[-1][1]["end"] * 1_000_000), keeps)
            lines = break_lines(run, corrections)
            text = "\n".join(lines)
            if not text.strip() or t0 is None or t1 is None:
                continue
            if t1 - t0 < min_dur_s * 1_000_000:
                continue  # 残段太短，来不及读
            caps.append({"text": text, "start": t0, "end": t1})
    return caps


def detect_leading_silence(path, threshold_db=-40, min_silence=0.3, probe_secs=60):
    """检测音频开头的静音时长（秒）。无前导静音返回 0。"""
    import re
    import subprocess
    try:
        r = subprocess.run(
            ["ffmpeg", "-hide_banner", "-nostats", "-i", path,
             "-af", f"silencedetect=noise={threshold_db}dB:d={min_silence}",
             "-t", str(probe_secs), "-f", "null", "-"],
            capture_output=True, text=True, timeout=60)
        err = r.stderr
        # 文件以静音开头时，第一个 silence_start ≈ 0
        for m in re.finditer(r"silence_start:\s*([\d.]+)", err):
            start = float(m.group(1))
            if start > 0.05:
                return 0.0  # 开头不是静音
            m2 = re.search(r"silence_end:\s*([\d.]+)", err[m.end():])
            if m2:
                return float(m2.group(1))
        return 0.0
    except Exception:
        return 0.0


def main():
    ap = argparse.ArgumentParser(description="生成带字幕+美颜的剪映 11.x 草稿")
    ap.add_argument("workspace", help="剪口播工作区目录（含 1_转录/2_分析）")
    ap.add_argument("--video", required=True, help="源视频路径")
    ap.add_argument("--delete", action="append", default=[],
                    help="删除区间秒 a:b，可多次")
    ap.add_argument("--out", default=None, help="草稿根目录（默认 staging 到工作区/4_剪映草稿）")
    ap.add_argument("--name", default=None, help="草稿名")
    ap.add_argument("--beauty", nargs="*", default=["磨皮:14", "美白:4", "匀肤:5", "清晰:4"],
                    help="美颜 强度:值（0-100，对齐用户手搓基准：磨皮14 美白4 匀肤5 清晰4）")
    ap.add_argument("--cover", default=None,
                    help="封面图（run_cut.sh 会先跑 build_cover.py 产出 3_审核/draft_cover.jpg）")
    ap.add_argument("--no-vip-beauty", action="store_true",
                    help="不加 VIP 皮肤管理项（默认加：丰盈4 祛斑祛痘3 祛法令纹4 祛黑眼圈3，对齐手动基准）")
    ap.add_argument("--font-size", type=float, default=13.0, help="字幕字号（剪映面板数值，默认 13）")
    ap.add_argument("--subtitle-y", type=float, default=-0.55,
                    help="字幕垂直位置（transform_y，正值=屏幕上方、负值=屏幕下方；2026-10-14 从 -0.68 上移至 -0.55 避开平台底部 UI）")
    ap.add_argument("--style", default="黑字白框", choices=["黑字白框", "白字黑框", "无"],
                    help="字幕预设样式（文字色+描边组合，默认 黑字白框）")
    ap.add_argument("--bgm", default=None, help="背景音乐文件（可复用剪映缓存曲库 mp3）")
    ap.add_argument("--bgm-volume", type=float, default=0.158,
                    help="BGM 音量 0-1（默认 0.158 ≈ -16dB，口播清楚、BGM 仅作垫底）")
    ap.add_argument("--no-denoise", action="store_true", help="不开音频降噪（默认开，rate 0.85 对齐手动基准）")
    ap.add_argument("--no-vocal-beauty", action="store_true",
                    help="不开人声美化（默认开，production_path 留空由剪映打开时重算——需 GUI 验证一次）")
    ap.add_argument("--no-fill-gaps", action="store_true",
                    help="不自动填充字幕空隙（默认把每条字幕出点延到下一条入点，等效右键『自动填充文本空隙』）")
    ap.add_argument("--no-beauty", action="store_true", help="不加美颜")
    ap.add_argument("--no-snap", action="store_true",
                    help="关闭词边界保护（默认开启：删除边界自动回缩，不劈开正在读的词）")
    ap.add_argument("--no-auto-cuts", action="store_true",
                    help="关闭自动删除区间推导（默认：无 --delete 时从 2_分析/auto_selected.json"
                         " + speech_errors.delete_idx 自动推导口癖/整句删除的时间区间）")
    ap.add_argument("--install", action="store_true",
                    help="生成到剪映真实草稿目录（需剪映已退出）")
    args = ap.parse_args()

    # —— 延迟导入（依赖 venv + PYTHONPATH）——
    sys.path.insert(0, PYJD_REPO)
    try:
        import pyJianYingDraft as draft
        from pyJianYingDraft import (BeautyType, ClipSettings, TextBorder,
                                     TextStyle, Timerange, VideoMaterial)
    except ImportError as e:
        die(f"pyJianYingDraft-aoguai 导入失败（需 venv python + 依赖）: {e}")

    ws = args.workspace
    words_file = os.path.join(ws, "1_转录", "subtitles_words.json")
    sent_file = os.path.join(ws, "2_分析", "sentence_map.json")
    corr_file = os.path.join(ws, "1_转录", "script_corrections.json")
    for p in (words_file, sent_file):
        if not os.path.exists(p):
            die(f"缺少输入文件: {p}")

    # —— 最终字幕优先：AI剪口播 skill 端 export_final_subtitles.js 的成品 ——
    #   3_审核/subtitles_final.json 的时间轴已是成片时间线（与 --delete 同源映射），
    #   分行已由 LLM/确定性断行完成 → 直接用，不再走本地词级启发式。
    final_sub = os.path.join(ws, "3_审核", "subtitles_final.json")
    words = load_json(words_file)
    sentences = load_json(sent_file)
    corrections = {}
    if os.path.exists(corr_file):
        obj = load_json(corr_file)
        corrections = {str(k): v for k, v in (obj.get("corrections") or {}).items()}
        print(f"· 精确逐字稿校正: {len(corrections)} 处")
    auto_sel = []
    errs = None
    auto_sel_file = os.path.join(ws, "2_分析", "auto_selected.json")
    errs_file = os.path.join(ws, "2_分析", "speech_errors.json")
    if os.path.exists(auto_sel_file):
        auto_sel = load_json(auto_sel_file) or []
    if os.path.exists(errs_file):
        errs = load_json(errs_file)

    # —— 视频时长 ——
    mat = VideoMaterial(args.video)
    duration_us = mat.duration
    print(f"· 视频: {os.path.basename(args.video)} "
          f"{mat.width}x{mat.height} {duration_us/1e6:.1f}s")

    # —— 粗剪 keeps：优先采用 skill exporter 的 computeFinalKeeps（吸附+内部二次切，单一真相源）——
    keeps = None
    if os.path.exists(final_sub):
        obj0 = load_json(final_sub)
        ks = obj0.get("keeps") or []
        if ks:
            keeps = [(int(k["start"] * 1_000_000), int((k["end"] - k["start"]) * 1_000_000)) for k in ks]
            print(f"· 粗剪: 采用 skill computeFinalKeeps → {len(keeps)} 段，"
                  f"成片 {sum(d for _, d in keeps)/1e6:.1f}s")

    if keeps is None:
        # 回退：--delete 手工 / auto-cuts 自动推导（口癖/整句删除的词→时间区间）
        deletes_s = []
        for d in args.delete:
            a, _, b = d.partition(":")
            deletes_s.append((float(a), float(b)))
        if not deletes_s and not args.no_auto_cuts:
            del_idx = set(int(i) for i in (auto_sel or []))
            del_idx |= set(int(i) for i in ((errs or {}).get("delete_idx") or []))
            spans = sorted((float(words[i]["start"]), float(words[i]["end"]))
                           for i in del_idx if 0 <= i < len(words)
                           and (words[i].get("isGap") or words[i].get("text")))
            M = 0.03
            merged = []
            for s, e in spans:
                if merged and s - merged[-1][1] <= 0.15:
                    merged[-1][1] = max(merged[-1][1], e)
                else:
                    merged.append([s, e])
            deletes_s = [(max(0.0, s - M), e + M) for s, e in merged]
            if deletes_s:
                print(f"· 自动删除区间: {len(deletes_s)} 段（来自口癖/整句删除 {len(del_idx)} 词）")
        if deletes_s and not args.no_snap:
            before = list(deletes_s)
            deletes_s = snap_deletes_to_words(deletes_s, words)
            for (a1, b1), (a2, b2) in zip(before, deletes_s):
                if (a1, b1) != (a2, b2):
                    print(f"· 词边界保护: 删除区间 [{a1:.2f},{b1:.2f}] → [{a2:.2f},{b2:.2f}]（不劈开词）")
            if len(deletes_s) != len(before):
                print(f"· 词边界保护: {len(before) - len(deletes_s)} 个区间回缩后为空，已忽略")
        keeps = build_keeps(duration_us, deletes_s)
        print(f"· 粗剪: 删 {len(deletes_s)} 段 → 保留 {len(keeps)} 段，"
              f"成片 {sum(d for _, d in keeps)/1e6:.1f}s")

    # —— 字幕 ——
    caps = None
    if os.path.exists(final_sub):
        obj = load_json(final_sub)
        cues = obj.get("cues") or []
        cand = [{"text": c["text"], "start": int(c["start"] * 1_000_000), "end": int(c["end"] * 1_000_000)}
                for c in cues if (c.get("text") or "").strip()]
        if cand:
            # 单调化：exporter 用未吸附的 keeps 映射时间，草稿端词边界吸附后可能出现毫秒级重叠
            cand.sort(key=lambda c: c["start"])
            mono, prev_end = [], 0
            for c in cand:
                s = max(c["start"], prev_end)
                e = max(c["end"], s + 50_000)
                if e - s < 50_000:
                    continue
                mono.append({"text": c["text"], "start": s, "end": e})
                prev_end = e
            caps = mono
            n_multi = sum(1 for c in caps if "\n" in c["text"])
            print(f"· 字幕: {len(caps)} 条（skill 最终字幕成品 subtitles_final.json，"
                  f"分行={obj.get('lineMethod', '?')}，多行 {n_multi} 条，时间轴=成片时间线）")
    if caps is None:
        caps = sentence_map_to_captions(words, sentences, corrections, keeps)
        print(f"· 字幕: {len(caps)} 条（本地词级启发式兜底：精确逐字稿校正词表）")

    # —— 建草稿 ——
    out_dir = args.out
    if args.install:
        # 写草稿前确保剪映退出（2026-10-13 首修，2026-10-14 强化）：
        # 进程名是 VideoFusion-macOS / VideoFusion-macOSTrayHelper，pgrep -x VideoFusion 匹配不到会漏检；
        # 剪映运行中重装草稿（remove→create）会让剪映随后保存时写坏草稿（加密双时间线 → 打开报「草稿内容已损坏」）。
        # 行为：检测到剪映运行 → 优雅退出主程序（TERM+轮询）→ 强退托盘（TERM 实测无效，-9）→ 兜底 -9 主程序。
        # 2026-10-14 实测教训：pkill -f 匹配完整命令行会误伤 Helper(GPU/Renderer) 子进程，
        #   导致剪映主程序不响应 TERM（或异常保护拉起）而退出失败；改用 pgrep/pkill -x 精确匹配进程名，
        #   子进程随主程序退出自动清理；TERM 后必须轮询等待而不是睡固定 2s。
        def _jy_pids():
            pids = set()
            for name in ("VideoFusion-macOS", "VideoFusion-macOSTrayHelper"):
                out = os.popen(f"pgrep -x '{name}'").read().split()
                pids.update(int(p) for p in out if p.strip().isdigit())
            return pids

        def _jianying_running():
            return bool(_jy_pids())

        def _wait_quit(seconds):
            waited = 0.0
            while _jianying_running() and waited < seconds:
                time.sleep(0.5)
                waited += 0.5
            return not _jianying_running()

        if _jianying_running():
            print("▶ 检测到剪映正在运行：自动退出（主程序+托盘）后继续安装（未保存的剪映编辑会丢失）...")
            # 1) 先 TERM 主程序（走剪映正常退出/保存流程），轮询最多 5s
            os.system("pkill -x 'VideoFusion-macOS' 2>/dev/null")
            _wait_quit(5)
            # 2) 托盘助手实测不响应 SIGTERM：TERM 后轮询 3s 再 -9
            os.system("pkill -x 'VideoFusion-macOSTrayHelper' 2>/dev/null")
            _wait_quit(3)
            # 3) 兜底：-9 主程序+托盘（子进程随主程序清理）
            os.system("pkill -9 -x 'VideoFusion-macOS' 2>/dev/null; pkill -9 -x 'VideoFusion-macOSTrayHelper' 2>/dev/null")
            _wait_quit(2)
            if _jianying_running():
                die("剪映未能自动退出——请手动退出剪映后重试 --install")
            print("· 剪映已退出，继续安装")
        out_dir = JY_DRAFTS_DIR
    if out_dir is None:
        out_dir = os.path.join(ws, "4_剪映草稿")
    os.makedirs(out_dir, exist_ok=True)

    name = args.name or f"剪口播_{datetime.now().strftime('%m%d_%H%M')}"
    # --install 时传 user_data_path，fork 才会把草稿注册进 root_meta_info.json（剪映列表可见）
    if args.install:
        # 重装前彻底清旧（文件夹+注册表旧条目）：否则注册表残留旧 draft_id/旧时长，
        # 剪映用旧 ID 校验新内容会报「草稿内容已损坏」
        try:
            from pyJianYingDraft.draft_registration import DraftFolderRegistration
            reg_clean = DraftFolderRegistration(out_dir, user_data_path=JY_USER_DATA)
            if os.path.isdir(os.path.join(out_dir, name)):
                reg_clean.remove_draft(name)
                print(f"· 已清除旧草稿与注册条目：{name}")
        except Exception as e:
            print(f"· 清除旧草稿跳过: {e}")
    folder = draft.DraftFolder(
        out_dir, user_data_path=JY_USER_DATA if args.install else None)
    script = folder.create_draft(
        name, mat.width, mat.height, fps=30, allow_replace=True)

    script.append_tracks([
        draft.TrackSpec(draft.TrackType.video, "main"),
        draft.TrackSpec(draft.TrackType.text, "caption"),
    ] + ([draft.TrackSpec(draft.TrackType.audio, "bgm")] if args.bgm else []))

    # —— 视频轨：保留段 + 美颜 ——
    beauty_args = [] if args.no_beauty else args.beauty
    for i, (src_start, dur) in enumerate(keeps):
        seg = draft.VideoSegment(
            args.video,
            target_timerange=Timerange(i and sum(d for _, d in keeps[:i]) or 0, dur),
            source_timerange=Timerange(src_start, dur))
        if beauty_args:
            for b in beauty_args:
                key, _, val = b.partition(":")
                bt = getattr(BeautyType, key, None)
                if bt is None:
                    die(f"未知美颜项: {key}（可选: 磨皮/美白/匀肤/清晰）")
                seg.add_beauty(bt, float(val))
        script.add_segment(seg, "main")

    # —— 文本轨：字幕（字号/预设样式可配，下三分之一）——
    # 预设样式 = 剪映文字面板「预设样式」前两种：黑字白框 / 白字黑框（文字色+描边组合）
    style_map = {
        "黑字白框": ((0.0, 0.0, 0.0), (1.0, 1.0, 1.0)),   # (文字色, 描边色)
        "白字黑框": ((1.0, 1.0, 1.0), (0.0, 0.0, 0.0)),
        "无": None,
    }
    style_cfg = style_map[args.style]
    for cap in caps:
        if style_cfg:
            fill, stroke = style_cfg
            seg = draft.TextSegment(
                cap["text"],
                Timerange(cap["start"], cap["end"] - cap["start"]),
                style=TextStyle(size=args.font_size, bold=True, color=fill),
                border=TextBorder(color=stroke),
                clip_settings=ClipSettings(transform_y=args.subtitle_y))
        else:
            seg = draft.TextSegment(
                cap["text"],
                Timerange(cap["start"], cap["end"] - cap["start"]),
                style=TextStyle(size=args.font_size, bold=True, color=(1.0, 1.0, 1.0)),
                clip_settings=ClipSettings(transform_y=args.subtitle_y))
        script.add_segment(seg, "caption")

    # —— BGM（沿用用户手动剪的设置：剪映曲库音乐、音量 ≈0.23-0.31、无淡入淡出）——
    if args.bgm:
        if not os.path.exists(args.bgm):
            die(f"BGM 文件不存在: {args.bgm}")
        bgm_mat = draft.AudioMaterial(args.bgm)
        timeline_dur = sum(d for _, d in keeps)
        sil_us = int(detect_leading_silence(args.bgm) * 1_000_000)
        src_start = min(sil_us, max(0, bgm_mat.duration - 1_000_000))
        dur = min(bgm_mat.duration - src_start, timeline_dur)
        if sil_us:
            print(f"· BGM 前导静音 {sil_us/1e6:.2f}s 已跳过（音乐从头即响）")
        bgm_seg = draft.AudioSegment(args.bgm,
                                     target_timerange=Timerange(0, dur),
                                     source_timerange=Timerange(src_start, dur),
                                     volume=args.bgm_volume)
        script.add_segment(bgm_seg, "bgm")
        print(f"· BGM: {os.path.basename(args.bgm)} 音量 {args.bgm_volume}")

    script.save()

    # —— 字幕素材字段镜像（对齐用户手动剪的真实草稿，解决"偏大/缩放不对"）——
    #   用户草稿的字幕是 type=subtitle（识别字幕），带素材级 font_size/initial_scale/
    #   border_*/shadow；我们生成的普通 text 缺这些 → 剪映渲染行为不同（偏大）。
    hexmap = {"黑字白框": ("#000000", "#ffffff"), "白字黑框": ("#ffffff", "#000000")}
    dj_path = script.save_path
    with open(dj_path, "r", encoding="utf-8") as f:
        dj = json.load(f)
    for t in dj.get("materials", {}).get("texts", []):
        t["type"] = "subtitle"
        t["font_size"] = args.font_size
        t["initial_scale"] = 1.0
        t["line_spacing"] = 0.02
        t["alignment"] = 1  # 居中（aoguai 默认写 0=左对齐，会把 subtitle 的默认居中盖掉）
        t["layer_weight"] = 1
        t["shadow_alpha"] = 0.9
        t["shadow_angle"] = -45.0
        t["shadow_distance"] = 5.0
        t["shadow_smoothing"] = 0.45
        if args.style in hexmap:
            tc, bc = hexmap[args.style]
            t["text_color"] = tc
            t["border_color"] = bc
            t["border_width"] = 0.08

    # —— 音频降噪 / 人声美化 / 字幕空隙填充（对齐用户手动操作，2026-10-12 基准）——
    # 降噪 = realtime_denoise（纯参数，引用剪映自带模型，安全）；
    # 人声美化 = vocal_beautify（剪映打开时会按 enable 重算 production 音频，production_path 留空）；
    # 空隙填充 = 每条字幕出点延长到下一条入点（等效右键『自动填充文本空隙』全选操作）。
    import uuid as _uuid
    DENOISE_MODEL = ("/Applications/VideoFusion-macOS.app/Contents/MacOS/../"
                     "Resources/audiosami/unet_denoise_44k_music_model_v1.0.model")
    n_den = n_vb = 0
    for tr in dj.get("tracks", []):
        if tr.get("type") != "video":
            continue
        for seg in tr.get("segments", []):
            src = seg.get("source_timerange") or {}
            if not args.no_denoise:
                did = _uuid.uuid4().hex.upper()
                dj["materials"].setdefault("realtime_denoises", []).append({
                    "id": did, "type": "realtime_denoise", "is_denoise": True,
                    "denoise_rate": 0.85, "path": DENOISE_MODEL, "sami_type": 2})
                seg.setdefault("extra_material_refs", []).append(did)
                n_den += 1
            if not args.no_vocal_beauty:
                vid = _uuid.uuid4().hex.upper()
                dj["materials"].setdefault("vocal_beautifys", []).append({
                    "id": vid, "type": "vocal_beautify", "enable": True,
                    "time_range": {"start": src.get("start", 0), "duration": src.get("duration", 0)},
                    "production_path": "", "ambient_sound_level": 75})
                seg.setdefault("extra_material_refs", []).append(vid)
                n_vb += 1
    if not args.no_fill_gaps:
        timeline_end_us = sum(d for _, d in keeps)
        for tr in dj.get("tracks", []):
            if tr.get("type") != "text":
                continue
            segs = sorted(tr.get("segments", []),
                          key=lambda s: s.get("target_timerange", {}).get("start", 0))
            n_fill = 0
            for a, b in zip(segs, segs[1:]):
                ta, tb = a["target_timerange"], b["target_timerange"]
                new_end = tb["start"]
                cur_end = ta["start"] + ta["duration"]
                if new_end > cur_end:
                    ta["duration"] = new_end - ta["start"]
                    n_fill += 1
            # 两端与画面对齐：第一条拉到 0s，最后一条延到成片结尾
            if segs:
                first = segs[0]["target_timerange"]
                if first["start"] > 0:
                    first["duration"] += first["start"]
                    first["start"] = 0
                    n_fill += 1
                last = segs[-1]["target_timerange"]
                last_end = last["start"] + last["duration"]
                if last_end < timeline_end_us:
                    last["duration"] = timeline_end_us - last["start"]
                    n_fill += 1
            if n_fill:
                print(f"· 字幕空隙填充/两端对齐: {n_fill} 处（首条到 0s、末条到 {timeline_end_us/1e6:.1f}s）")
    # —— 三轨末端强制齐平（视频/字幕/BGM 同点位截止，2026-10-13 用户定版）——
    #   剪映保存时会把音频段量化到帧网格（实测 BGM 比视频短 0.03s）——这里以视频末端为基准钉死
    _vt = next((t for t in dj.get("tracks", []) if t.get("type") == "video"), None)
    if _vt and _vt.get("segments"):
        _end = max(s["target_timerange"].get("start", 0) + s["target_timerange"].get("duration", 0)
                   for s in _vt["segments"])
        for tr in dj.get("tracks", []):
            segs = tr.get("segments", [])
            if not segs or tr.get("type") == "video":
                continue
            last = sorted(segs, key=lambda s: s["target_timerange"].get("start", 0))[-1]["target_timerange"]
            cur_end = last.get("start", 0) + last.get("duration", 0)
            if cur_end != _end:
                if tr["type"] == "audio":
                    # BGM：源音频远长于成片，同步扩 source/target 到视频末端
                    last["duration"] = _end - last.get("start", 0)
                    seg_src = segs[-1].setdefault("source_timerange", {})
                    seg_src["duration"] = last["duration"]
                else:  # text
                    if cur_end < _end:
                        last["duration"] = _end - last.get("start", 0)
                    else:
                        last["duration"] = max(0, _end - last.get("start", 0))
        print(f"· 三轨末端齐平: 视频/字幕/BGM 均截止于 {_end/1e6:.2f}s")
    if n_den:
        print(f"· 音频降噪: {n_den} 段（rate 0.85）" + (f" + 人声美化 {n_vb} 段（production 由剪映重算）" if n_vb else ""))

    # —— 美颜顶层 value 统一矫正（剪映面板读顶层 value；aoguai 的匀肤写在 adjust_params、顶层留 0.0）——
    beauty_vals = {}
    for b in (beauty_args or []):
        key, _, val = b.partition(":")
        beauty_vals[key] = float(val) / 100.0
    for e in dj.get("materials", {}).get("effects", []):
        if e.get("name") in beauty_vals and e.get("value") != beauty_vals[e["name"]]:
            e["value"] = beauty_vals[e["name"]]

    # —— VIP 皮肤管理项（丰盈/祛斑祛痘/祛法令纹/祛黑眼圈）——
    #   aoguai BeautyType 只有前四项；模板字段取自剪映自动写入本机缓存的条目（id/path/intensity_key），
    #   algorithm_artifact_path 留空由剪映重算。values 0-100。
    VIP_TPL = [
        {"name": "丰盈", "value": 4, "resource_id": "7408076532146605312",
         "third": "7165761391037518350", "intensity_key": "face_adjust_fuling",
         "path": os.path.expanduser("~/Movies/JianyingPro/User Data/Cache/effect/7408077026705280256/74ded1bf06987b66866e6c2fc72a9e24")},
        {"name": "祛斑祛痘", "value": 3, "resource_id": "7442228961163088434",
         "third": "7442228961163088434", "intensity_key": "",
         "path": os.path.expanduser("~/Movies/JianyingPro/User Data/Cache/effect/7442228961163088434/e8b424917121b52fc69cba119274cc47")},
        {"name": "祛法令纹", "value": 4, "resource_id": "7408077446257331471",
         "third": "7127560078508429831", "intensity_key": "face_adjust_NasolabialFolds",
         "path": os.path.expanduser("~/Movies/JianyingPro/User Data/Cache/effect/7407779333319724340/cb7465c410f343f3ee75b2f07687c854")},
        {"name": "祛黑眼圈", "value": 3, "resource_id": "7408077132145937679",
         "third": "7127559798861599268", "intensity_key": "face_adjust_Pouch",
         "path": os.path.expanduser("~/Movies/JianyingPro/User Data/Cache/effect/7407779333319724340/cb7465c410f343f3ee75b2f07687c854")},
    ]
    if not args.no_vip_beauty:
        n_vip = 0
        for tr in dj.get("tracks", []):
            if tr.get("type") != "video":
                continue
            for seg in tr.get("segments", []):
                for tpl in VIP_TPL:
                    entry = {
                        "id": _uuid.uuid4().hex,
                        "resource_id": tpl["resource_id"],
                        "third_resource_id": tpl["third"],
                        "name": tpl["name"],
                        "type": "figure",
                        "sub_type": "auto_beauty",
                        "path": tpl["path"],
                        "item_effect_type": 21,
                        "category_id": "skin_management",
                        "source_platform": 1,
                        "value": tpl["value"] / 100.0,
                        "adjust_params": [{"name": "0", "value": tpl["value"] / 100.0}],
                        "intensity_key": tpl.get("intensity_key") or "",
                        "algorithm_artifact_path": "",
                        "color_match_info": {},
                        "multi_language_current": "",
                        "beauty_face_auto_retouch_info": {},
                        "apply_target_type": 0,
                    }
                    dj["materials"].setdefault("effects", []).append(entry)
                    seg.setdefault("extra_material_refs", []).append(entry["id"])
                    n_vip += 1
        if n_vip:
            print(f"· VIP 美颜: {n_vip} 项（丰盈4/祛斑祛痘3/祛法令纹4/祛黑眼圈3 × 每视频段）")
    with open(dj_path, "w", encoding="utf-8") as f:
        json.dump(dj, f, ensure_ascii=False, indent=2)
    print(f"· 字幕素材已镜像为 subtitle 类型（font_size={args.font_size:g} initial_scale=1.0 阴影+描边字段对齐手动基准）")

    final_dir = out_dir if args.install else os.path.join(out_dir, name)
    draft_dir = os.path.join(final_dir, name) if args.install else final_dir  # --install 时草稿本体在 out_dir/<name>/

    # —— 封面：draft_cover.jpg + meta/注册表字段（剪映封面机制，2026-10-13）——
    #   草稿目录放 draft_cover.jpg；draft_meta_info.draft_cover=相对名；
    #   root_meta_info 条目 draft_cover=绝对路径。由 run_cut.sh 先跑 build_cover.py 产出图片。
    if args.cover and os.path.exists(args.cover):
        cover_dst = os.path.join(draft_dir, "draft_cover.jpg")
        shutil.copyfile(args.cover, cover_dst)
        # draft_local_cover.jpg（180x240）：编辑器/导出预览的封面来源（codex-jianying-draft-cover 实证）
        from PIL import Image, ImageOps
        with Image.open(args.cover) as im:
            ImageOps.fit(im.convert("RGB"), (180, 240),
                         method=Image.Resampling.LANCZOS, centering=(0.5, 0.75)).save(  # 重心偏下：保住标题/字幕条
                os.path.join(draft_dir, "draft_local_cover.jpg"),
                format="JPEG", quality=95, subsampling=0, optimize=True)
        meta_path = os.path.join(draft_dir, "draft_meta_info.json")
        if os.path.exists(meta_path):
            meta = json.load(open(meta_path, encoding="utf-8"))
            meta["draft_cover"] = "draft_cover.jpg"
            # 补全 meta 标准字段（缺失时剪映重存会规范化 meta 并清掉封面文件——实测 2026-10-13）
            META_DEFAULTS = {
                "cloud_draft_cover": False, "cloud_draft_sync": False,
                "draft_cloud_package_type": "", "draft_has_unfinished_aigc_video_effect": False,
                "draft_is_ae_produce": False, "draft_is_ai_translate": False,
                "draft_is_cloud_temp_draft": False, "draft_is_infinite_canvas_draft": False,
                "draft_is_pippit_draft": False, "draft_is_web_article_video": False,
                "draft_web_article_video_enter_from": "", "draft_need_rename_folder": False,
                "pippit_avatar_url": "", "pippit_extra_info": "", "pippit_id": "", "pippit_user_name": "",
                "tm_draft_cloud_entry_id": -1, "tm_draft_cloud_parent_entry_id": -1,
                "tm_draft_cloud_space_id": -1, "tm_draft_cloud_user_id": -1,
            }
            for k, v in META_DEFAULTS.items():
                meta.setdefault(k, v)
            open(meta_path, "w", encoding="utf-8").write(json.dumps(meta, ensure_ascii=False, indent=2))
        # 注册表条目补 draft_cover 绝对路径（--install 时才存在）
        if args.install and JY_USER_DATA:
            reg_path = os.path.join(JY_USER_DATA, "Projects", "com.lveditor.draft", "root_meta_info.json")
            try:
                reg = json.load(open(reg_path, encoding="utf-8"))
                for e in reg.get("all_draft_store", []):
                    if name in (e.get("draft_fold_path", "") or ""):
                        e["draft_cover"] = cover_dst
                open(reg_path, "w", encoding="utf-8").write(json.dumps(reg, ensure_ascii=False, indent=2))
            except Exception as e:
                print(f"· 注册表封面字段补写失败（不阻塞）: {e}")
        print(f"· 封面: draft_cover.jpg（{os.path.getsize(cover_dst)}B）已写入草稿")

        # —— 嵌套封面子草稿（剪映保存时从它重渲染封面——持久化的真正机制，2026-10-13 破译）——
        #   结构复刻自用户手动封面（materials.drafts[0] = 背景图；顶层 cover.cover_draft_id
        #   指向内层 draft.id+"_material"）。
        #   【一致性关键】背景图直接用 args.cover（PIL 已把标题烘进图里），嵌套内【不放文字段】——
        #   否则列表缩略图=嵌套渲染（模板文字位）、导出预览=local_cover（PIL 文字位），两套排版不一致
        #   （用户实测工作台与导出封面不同图，2026-10-13）。codex-jianying-draft-cover 同款做法。
        cover_meta_p = os.path.join(os.path.dirname(args.cover), "cover_meta.json")
        cover_frame = os.path.join(os.path.dirname(args.cover), "cover_frame.jpg")
        cfg = json.load(open(cover_meta_p, encoding="utf-8")) if os.path.exists(cover_meta_p) else {}
        title_txt = (cfg.get("title") or "").strip()
        if title_txt and os.path.exists(cover_frame):
            tpl_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets", "cover_nested_template.json")
            if os.path.exists(tpl_path):
                tpl = json.load(open(tpl_path, encoding="utf-8"))
                sub = json.loads(json.dumps(tpl["nested"]))
                inner = sub["draft"]
                cov_uuid = str(_uuid.uuid4()).upper()
                res_dir = os.path.join(draft_dir, "Resources", "cover")
                os.makedirs(res_dir, exist_ok=True)
                shutil.copyfile(cover_frame, os.path.join(res_dir, f"{cov_uuid}.jpg"))
                PH = "##_draftpath_placeholder_0E685133-18CE-45ED-8CB8-2904A212EC80_##"
                old_inner_id = inner.get("id")
                mapping = {}
                def _remap(o):
                    if isinstance(o, dict): return {k: _remap(v) for k, v in o.items()}
                    if isinstance(o, list): return [_remap(x) for x in o]
                    if isinstance(o, str) and re.fullmatch(
                            r"[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}", o):
                        if o not in mapping: mapping[o] = str(_uuid.uuid4()).upper()
                        return mapping[o]
                    return o
                sub = _remap(sub)
                inner = sub["draft"]
                inner["materials"]["videos"][0]["path"] = f"{PH}/Resources/cover/{cov_uuid}.jpg"
                # 文字段=真文字（导出页「编辑封面」可直接改字/样式/位置）。位置对齐 PIL 布局：
                #   剪映 transform.y 正=向上，中心H = 0.5 - transform_y/2 → 下0.655→-0.31 / 中0.47→0.06 / 上0.15→0.7
                pos_y = {"下": -0.31, "中": 0.06, "上": 0.70}[cfg.get("title_pos", "下")]
                for tr in inner.get("tracks", []):
                    if tr.get("type") != "text": continue
                    for seg in tr.get("segments", []):
                        seg.setdefault("clip", {}).setdefault("transform", {})["y"] = pos_y
                tc = inner["materials"]["texts"][0]
                content = json.loads(tc["content"])
                content["text"] = title_txt
                for st in content.get("styles", []):
                    st["range"] = [0, len(title_txt)]
                    if cfg.get("color") == "黄":
                        st["fill"]["content"]["solid"]["color"] = [0.969, 0.961, 0.478]
                    elif cfg.get("color") == "白":
                        st["fill"]["content"]["solid"]["color"] = [1.0, 1.0, 1.0]
                    # 橙 = 模板默认 [1, 0.443, 0]
                tc["content"] = json.dumps(content, ensure_ascii=False)
                # 嵌套时间线放主时间线之后（codex 实现同款：duration+1s 起，绝不干扰主轨）
                shift = int(dj.get("duration") or 0) + 1_000_000
                for tr in inner.get("tracks", []):
                    for seg in tr.get("segments", []):
                        tt = seg.get("target_timerange", {})
                        if tt.get("start") is not None:
                            tt["start"] = tt.get("start", 0) + shift
                # 一致性铁律（参考 960b）：sub.id == cover.cover_draft_id == 内层draft.id + "_material"
                # （sub.id 带 _material 后缀不是纯 UUID，重映射不会碰它——必须显式对齐，否则剪映按
                #   cover_draft_id 查子草稿查不到，封面被静默忽略）
                new_inner_id = mapping.get(old_inner_id, old_inner_id)
                sub["id"] = f"{new_inner_id}_material"
                dj.setdefault("materials", {})["drafts"] = [sub]
                dj["cover"] = {"type": "image",
                               "cover_draft_id": f"{new_inner_id}_material",
                               "sub_type": "local", "cover_template": None,
                               "web_cover_info": None}
                print(f"· 嵌套封面子草稿已注入（标题「{title_txt}」= 真文字层（编辑封面可改），背景帧 Resources/cover/{cov_uuid}.jpg 无字）")
            else:
                print("· 缺 cover_nested_template.json，跳过嵌套封面（封面仍会显示但打开草稿后会被重画）")
        else:
            print("· 缺封面图，跳过嵌套封面")

    # —— 外层草稿规范化：对齐剪映 11.6 原生保存的版本/平台字段 ——
    #   aoguai 模板残留 new_version=143/platform=app 9.0.1/legacy 键；旧版本号会让
    #   剪映走老解析路径（实测忽略 materials.drafts 嵌套封面）。基准取自用户 11.6 原生草稿。
    dj["new_version"] = "189.0.0"
    dj.pop("version", None)
    dj["platform"] = {"os": "mac", "os_version": "27.2", "app_id": 3704,
                      "app_version": "11.5.3", "app_source": "lv_default",
                      "device_id": "", "hard_disk_id": ""}
    dj["last_modified_platform"] = {"os": "mac", "os_version": "27.2", "app_id": 3704,
                                    "app_version": "11.6.0", "app_source": "lv_default",
                                    "device_id": "", "hard_disk_id": ""}
    for k in ("create_time", "draft_type", "fps", "free_render_index_mode_on",
              "keyframe_graph_list", "lyrics_effects", "relationships",
              "static_cover_image_path", "update_time"):
        dj.pop(k, None)
    with open(dj_path, "w", encoding="utf-8") as f:
        json.dump(dj, f, ensure_ascii=False, indent=2)
    print(f"· 草稿规范化: new_version=189.0.0 platform=mac/11.6（对齐原生草稿，嵌套封面可被识别）")

    print(f"✅ 草稿已生成: {os.path.join(out_dir, name)}")
    print(f"   含视频轨 {len(keeps)} 段（美颜: {'+'.join(beauty_args) or '无'}）"
          f"+ 字幕轨 {len(caps)} 句")
    if not args.install:
        print("   （staging 目录——确认无误后用 --install 装入剪映，或手动拷贝）")


if __name__ == "__main__":
    main()
