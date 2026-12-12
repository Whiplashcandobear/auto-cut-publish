#!/usr/bin/env python3
"""口播 BGM 库构建器（2026-11-09）

把 bgm/sources.json 里登记的曲子，统一处理成「可直接上轨」的库文件：

    下载 → 剪掉开头空白 → 响度归一到 targetLufs → 44.1k 立体声 128k mp3
    → 写 bgm/library/<id>.mp3 + bgm/library.json（页面和出片都读这个 manifest）

为什么必须统一响度：成片里 BGM 音量是**写死的一个系数**（默认 0.158，见
run_cut.sh 的 BGM_VOL）。素材原始响度差 10dB 的话，同一个系数下有的曲子几乎听不见、
有的盖过人声。所以入库时把每条都归一到同一个 LUFS，0.158 才对每条都成立。

用法：
    python3 pipeline/bgm/build_library.py                 # 全量重建（已存在也重做）
    python3 pipeline/bgm/build_library.py --only warm-piano,tender
    python3 pipeline/bgm/build_library.py --keep-cache    # 不重新下载（改参数调音时用）
    python3 pipeline/bgm/build_library.py --check         # 只体检现有库，不写文件

依赖：ffmpeg / ffprobe（管线本来就要）、Python 3.9+
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
BGM_DIR = os.path.abspath(os.path.join(HERE, "..", "..", "bgm"))
SOURCES = os.path.join(BGM_DIR, "sources.json")
LIB_DIR = os.path.join(BGM_DIR, "library")
PREVIEW_DIR = os.path.join(BGM_DIR, "preview")
LIB_JSON = os.path.join(BGM_DIR, "library.json")
CACHE_DIR = os.path.join(BGM_DIR, ".cache")
PREVIEW_SECONDS = 45      # 页面试听片段长度
PREVIEW_KBPS = 96         # 96k 立体声 ≈ 540KB/45s，手机流量能接受
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"


def run(cmd, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, **kw)
    if r.returncode != 0:
        raise RuntimeError(f"{cmd[0]} 失败: {(r.stderr or '').strip().splitlines()[-1:]}")
    return r.stdout


def duration(path):
    out = run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
               "-of", "csv=p=0", path])
    return float(out.strip() or 0)


def loudness(path):
    """返回 (integrated LUFS, true peak dBTP, LRA)"""
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", path,
                        "-af", "ebur128=peak=true", "-f", "null", "-"],
                       capture_output=True, text=True)
    text = (r.stderr or "")
    tail = text[text.rfind("Summary:"):] if "Summary:" in text else text
    i = tp = lra = None
    for line in tail.splitlines():
        s = line.strip()
        if s.startswith("I:") and i is None:
            i = float(s.split()[1])
        elif s.startswith("Peak:") and tp is None:
            tp = float(s.split()[1])
        elif s.startswith("LRA:") and lra is None:
            lra = float(s.split()[1])
    if i is None:
        raise RuntimeError(f"读不出响度: {path}")
    return i, tp, (lra or 0.0)


def download(url, dest):
    if os.path.exists(dest) and os.path.getsize(dest) > 100_000:
        return dest
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    print(f"   ⬇️  {os.path.basename(dest)}")
    run(["curl", "-sS", "-L", "--max-time", "180", "-A", UA, "-o", dest, url])
    if os.path.getsize(dest) < 100_000:
        raise RuntimeError(f"下载文件过小，可能不是音频: {url}")
    return dest


def convert(src, dest, target_lufs):
    """剪头静音 + 静态增益（保持原有动态，不做压缩）+ 峰值兜底限幅"""
    lufs, peak, _ = loudness(src)
    gain = target_lufs - lufs
    chain = ("silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.08")
    # 增益后真峰值超过 -1.0 dBTP 才挂限幅，避免无谓地动到动态
    if peak + gain > -1.0:
        chain += f",volume={gain:.2f}dB,alimiter=level_in=1:limit=0.89:attack=5:release=50"
        limited = True
    else:
        chain += f",volume={gain:.2f}dB"
        limited = False
    tmp = dest + ".part.mp3"
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", src,
         "-af", chain, "-ac", "2", "-ar", "44100", "-b:a", "128k",
         "-map_metadata", "-1", tmp])
    os.replace(tmp, dest)
    return {"srcLufs": round(lufs, 1), "srcPeak": round(peak, 1),
            "gainDb": round(gain, 2), "limited": limited}


def make_preview(src, dest, dur):
    """审核页试听用的短片段：从 8s 起取 45s，带淡入淡出。

    成片用的是 library/ 里的整轨；preview/ 只是给手机页面听个感觉的，
    所以单独出一份小文件——12 条整轨 30MB 全传服务器没必要，用户点一下下 3MB 也浪费。
    """
    start = 8.0 if dur > PREVIEW_SECONDS + 12 else 0.0
    length = min(PREVIEW_SECONDS, max(8.0, dur - start))
    fade_out = max(0.5, length - 1.5)
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
         "-ss", f"{start:.2f}", "-t", f"{length:.2f}", "-i", src,
         "-af", f"afade=t=in:d=0.6,afade=t=out:st={fade_out:.2f}:d=1.5",
         "-ac", "2", "-ar", "44100", "-b:a", f"{PREVIEW_KBPS}k",
         "-map_metadata", "-1", dest])
    return {"start": round(start, 1), "seconds": round(length, 1)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="", help="只处理这些 id（逗号分隔）")
    ap.add_argument("--keep-cache", action="store_true", help="已有缓存就不重新下载")
    ap.add_argument("--check", action="store_true", help="只体检，不写文件")
    args = ap.parse_args()

    src = json.load(open(SOURCES, encoding="utf-8"))
    target = float(src.get("targetLufs", -18.0))
    volume = float(src.get("targetVolume", 0.158))
    only = {x.strip() for x in args.only.split(",") if x.strip()}

    if not args.check:
        os.makedirs(LIB_DIR, exist_ok=True)
        os.makedirs(PREVIEW_DIR, exist_ok=True)
        os.makedirs(CACHE_DIR, exist_ok=True)
    elif not os.path.isdir(LIB_DIR):
        sys.exit("库目录还不存在，先跑一次完整构建")

    out_tracks = []
    # --only 模式：沿用现有清单里未重做的条目，否则 library.json 会被写成只剩一条
    prev_tracks = {}
    if os.path.exists(LIB_JSON):
        try:
            for t in json.load(open(LIB_JSON, encoding="utf-8")).get("tracks", []):
                if t.get("id"):
                    prev_tracks[t["id"]] = t
        except Exception:
            pass
    print(f"🎵 BGM 库构建 · {len(src['tracks'])} 条 · 目标响度 {target} LUFS")
    for t in src["tracks"]:
        tid = t["id"]
        if only and tid not in only:
            if tid in prev_tracks:
                out_tracks.append(prev_tracks[tid])   # 没重做的沿用旧记录
            continue
        dest = os.path.join(LIB_DIR, f"{tid}.mp3")
        print(f"\n▶ {tid}  {t['name']}（{t.get('en', '')}）")
        try:
            if args.check:
                if not os.path.exists(dest):
                    print("   ⚠️  库里没有这个文件")
                    continue
                info = {}
            else:
                if t.get("local"):
                    raw = os.path.join(BGM_DIR, t["local"])
                    if not os.path.exists(raw):
                        raise RuntimeError(f"缺本地源文件 {raw}")
                    cache = raw
                else:
                    cache = os.path.join(CACHE_DIR, f"{tid}.mp3")
                    if not (args.keep_cache and os.path.exists(cache)):
                        download(t["source"], cache)
                    else:
                        print("   ♻️  用缓存")
                info = convert(cache, dest, target)
                if info.get("limited"):
                    print(f"   ⚠️  增益 {info['gainDb']:+.1f} dB 会把峰值顶到 "
                          f"{info['srcPeak'] + info['gainDb']:.1f} dBTP，已挂限幅")
            lufs, peak, lra = loudness(dest)
            dur = duration(dest)
            size = os.path.getsize(dest) / 1048576
            prev = {"start": 0, "seconds": 0}
            if not args.check:
                prev = make_preview(dest, os.path.join(PREVIEW_DIR, f"{tid}.mp3"), dur)
            rec = {
                "id": tid,
                "name": t["name"],
                "mood": t.get("mood", ""),
                "en": t.get("en", ""),
                "artist": t.get("artist", ""),
                "dur": round(dur, 1),
                "lufs": round(lufs, 1),
                "lra": round(lra, 1),
                "volume": volume,
                "file": f"{tid}.mp3",
                "previewFrom": prev["start"],
                "previewSeconds": prev["seconds"],
                "source": t.get("source", ""),
                "license": src["license"]["name"],
            }
            flag = "✅" if abs(lufs - target) <= 1.2 else "⚠️ 响度偏离"
            print(f"   {flag} {dur:.0f}s · {lufs:.1f} LUFS · LRA {lra:.1f} · {size:.2f} MB")
            out_tracks.append(rec)
        except Exception as e:
            print(f"   ❌ {e}")

    if args.check:
        total = sum(os.path.getsize(os.path.join(LIB_DIR, f)) for f in os.listdir(LIB_DIR)
                    if f.endswith(".mp3")) / 1048576
        print(f"\n库体积合计 {total:.1f} MB")
        return

    lib = {
        "version": 1,
        "note": "口播 BGM 库。页面按 id 选曲，出片按 id 找 bgm/library/<id>.mp3。",
        "license": src["license"],
        "targetLufs": target,
        "defaultVolume": volume,
        "tracks": out_tracks,
    }
    json.dump(lib, open(LIB_JSON, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print(f"\n✅ 写入 {LIB_JSON}（{len(out_tracks)} 条）")


if __name__ == "__main__":
    main()
