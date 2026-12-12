#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
smoke_concat.py — 升级后的引擎/管线冒烟（10 秒判定"还能不能出片"）

为什么要有这个
--------------
2026-11-09 把 Concat 从 0.2.7 升到 0.2.10（409 个提交），靠的就是"4 秒素材跑
一遍真实脚本"发现上游把 14 个 look 包目录名改了没改 id、启动即 panic。升级前后
各跑一次，10 秒就知道引擎有没有漂。

这个脚本不测功能，只测**能不能交付**：分辨率、帧率、位深、时长、响度、真峰、
字幕有没有真的画出来。任何一项不对 → 退出码 1（升级后先跑它，再出真片）。

用法：
  .venv/bin/python pipeline/tools/smoke_concat.py           # 跑一遍
  .venv/bin/python pipeline/tools/smoke_concat.py --keep    # 保留中间产物（排查用）

退出码：0 全部通过 · 1 有项不达标 · 2 环境不可用（缺 ffmpeg / 缺 concat-cli）
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PIPELINE = os.path.dirname(HERE)
SKILL = os.path.dirname(PIPELINE)
sys.path.insert(0, os.path.join(PIPELINE, "render"))
from audio_post import measure_loudness, stream_metrics  # noqa: E402

PY = os.path.join(SKILL, ".venv", "bin", "python")
if not os.path.exists(PY):
    PY = sys.executable
CLI = os.path.join(os.environ.get("CONCAT_SRC", os.path.expanduser("~/project/Concat")),
                   "src", "target", "release", "concat-cli")

DUR = 4
EXPECT_W, EXPECT_H = 2160, 3840
EXPECT_FPS = 30.0
LUFS_RANGE = (-16.5, -13.5)
TP_MAX = -1.0

PASS, FAIL = "PASS", "FAIL"


def log(m):
    print(f"· {m}", flush=True)


def check(results, name, ok, detail):
    results.append((name, PASS if ok else FAIL, detail))
    icon = "✅" if ok else "❌"
    print(f"  {icon} {name}：{detail}", flush=True)


def make_source(dst):
    """4s 1080x1920 测试片：画面带时间码（好验证帧），音频是 440Hz 正弦。"""
    subprocess.run([
        "ffmpeg", "-y", "-v", "error",
        "-f", "lavfi", "-i", f"testsrc2=size=1080x1920:rate=30:duration={DUR}",
        "-f", "lavfi", "-i", f"sine=frequency=440:duration={DUR}",
        "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-shortest", dst], check=True)


def make_subs(path):
    json.dump({
        "keeps": [{"start": 0.0, "end": float(DUR)}],
        "cues": [
            {"start": 0.2, "end": 2.0, "text": "这是一条测试字幕，用来验证中文换行和字号"},
            {"start": 2.2, "end": 3.8, "text": "第二句"},
        ],
    }, open(path, "w", encoding="utf-8"), ensure_ascii=False)


def frame_has_ink(png_path):
    """字幕帧里有没有黑字（黑字白描边）：取暗像素占比。"""
    try:
        out = subprocess.run(
            ["ffmpeg", "-v", "error", "-i", png_path, "-vf",
             "crop=iw:ih/3:0:ih*2/3,format=gray", "-f", "rawvideo", "-"],
            capture_output=True).stdout
        if not out:
            return False
        dark = sum(1 for b in out if b < 60)
        return dark / len(out) > 0.001
    except Exception:  # noqa: BLE001
        return False


def main():
    ap = argparse.ArgumentParser(description="Concat 管线冒烟")
    ap.add_argument("--keep", action="store_true", help="保留中间产物")
    args = ap.parse_args()

    if not os.path.exists(CLI):
        print(f"❌ 找不到 concat-cli: {CLI}", file=sys.stderr)
        sys.exit(2)
    if not shutil.which("ffmpeg"):
        print("❌ 找不到 ffmpeg", file=sys.stderr)
        sys.exit(2)

    tmp = tempfile.mkdtemp(prefix="concat-smoke-")
    src = os.path.join(tmp, "src.mp4")
    subs = os.path.join(tmp, "subs_final.json")
    cover = os.path.join(tmp, "cover.jpg")
    proj = os.path.join(tmp, "proj")        # --project-dir 只是落点
    proj_real = os.path.join(tmp, "smoke")  # 实际工程目录 = location/name
    out = os.path.join(tmp, "final")
    results = []

    try:
        log(f"工作目录：{tmp}")
        make_source(src)
        make_subs(subs)
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", src,
                        "-vf", "select=eq(n\\,30)", "-vframes", "1", cover], check=True)

        log("① 跑时间线构建（build_concat_timeline.py）…")
        t0 = time.time()
        r = subprocess.run([PY, os.path.join(PIPELINE, "render", "build_concat_timeline.py"),
                            "--video", src, "--subs-final", subs,
                            "--project-dir", proj, "--name", "smoke",
                            "--burn-cover", cover],
                           capture_output=True, text=True)
        if r.returncode != 0:
            print(r.stdout[-2000:], r.stderr[-2000:], file=sys.stderr)
            check(results, "时间线构建", False, f"退出码 {r.returncode}")
            _finish(results, tmp, args.keep)
            return
        check(results, "时间线构建", True, f"用时 {time.time() - t0:.1f}s")

        log("② 跑出片入口（finalize_concat.py，含音频整片后处理）…")
        t1 = time.time()
        r = subprocess.run([PY, os.path.join(PIPELINE, "render", "finalize_concat.py"),
                            "--project", proj_real, "--out", out, "--name", "smoke"],
                           capture_output=True, text=True)
        if r.returncode != 0:
            print(r.stdout[-2000:], r.stderr[-2000:], file=sys.stderr)
            check(results, "出片", False, f"退出码 {r.returncode}")
            _finish(results, tmp, args.keep)
            return
        check(results, "出片", True, f"用时 {time.time() - t1:.1f}s")

        mp4 = os.path.join(out, "smoke_4K.mp4")
        if not os.path.exists(mp4):
            check(results, "成片存在", False, mp4)
            _finish(results, tmp, args.keep)
            return
        m = stream_metrics(mp4)

        check(results, "分辨率", (m.get("width"), m.get("height")) == (EXPECT_W, EXPECT_H),
              f"{m.get('width')}x{m.get('height')}")
        check(results, "帧率", abs((m.get("fps") or 0) - EXPECT_FPS) < 0.05,
              f"{m.get('fps_rational')} = {m.get('fps'):.3f}fps")
        check(results, "位深", m.get("pix_fmt") in ("yuv420p10le", "yuv420p"),
              f"{m.get('pix_fmt')}")
        check(results, "时长", abs((m.get("duration") or 0) - DUR) < 0.35,
              f"{m.get('duration'):.2f}s（期望 {DUR}s）")
        check(results, "音轨", bool(m.get("a_codec")),
              f"{m.get('a_codec')} {m.get('sample_rate')}Hz {m.get('channels')}ch "
              f"{round((m.get('a_bitrate') or 0)/1000)}kbps")

        lm = measure_loudness(mp4)
        if lm:
            i, tp = float(lm["input_i"]), float(lm["input_tp"])
            check(results, "整片响度", LUFS_RANGE[0] <= i <= LUFS_RANGE[1],
                  f"{i:.2f} LUFS（目标 -15，容差 {LUFS_RANGE}）")
            check(results, "真峰值", tp <= TP_MAX, f"{tp:.2f} dBTP（≤ {TP_MAX}）")
        else:
            check(results, "整片响度", False, "量不到")
            check(results, "真峰值", False, "量不到")

        png = os.path.join(tmp, "frame.png")
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", "1.2", "-i", mp4,
                        "-vframes", "1", png], check=False)
        check(results, "字幕已上画", frame_has_ink(png), "第 1.2s 帧下半部有黑字像素")

        _finish(results, tmp, args.keep)
    finally:
        if not args.keep:
            shutil.rmtree(tmp, ignore_errors=True)


def _finish(results, tmp, keep):
    failed = [r for r in results if r[1] == FAIL]
    print(f"\n  {'✅' if not failed else '❌'} 冒烟："
          f"{len(results) - len(failed)}/{len(results)} 通过"
          + (f" → 失败：{[r[0] for r in failed]}" if failed else ""))
    if keep:
        print(f"  中间产物：{tmp}")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
