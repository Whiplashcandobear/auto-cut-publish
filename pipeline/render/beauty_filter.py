#!/usr/bin/env python3
"""beauty_filter.py — 基础美颜预处理（OpenCV 纯算法，Concat 渲染管线的上游工序）

位置：run_cut.sh final 阶段、Concat 导入【之前】——先把源视频美颜成 <name>_beauty.mp4，
下游 build_concat_timeline.py / build_cover.py 一律引用美颜版（封面选帧也吃到美颜）。

算法（vendored Apache-2.0，见 beauty/NOTICE.md）：
  磨皮 grindSkin（双边滤波保边平滑）+ 美白 LUT + 亮度/对比度/饱和度/锐化；
  人脸 ROI（YuNet，可选）：检测→外扩→椭圆羽化，美颜只在脸内生效，失败回退全局。

用法：
  python beauty_filter.py <输入视频> <输出视频> [选项]

选项（默认值对齐剪映轻度基准：磨皮14/美白4 量级）：
  --grind 1.5        磨皮强度 0-10（0=关；1-3 自然，>5 塑料感）
  --whiten 5         美白强度 0-100（10-30 微亮，100 换肤色）
  --brightness 0     亮度 -100..100
  --contrast 0       对比度 -100..100
  --saturation 0     饱和度 -100..100
  --sharpen 0.1      锐化 0-5（磨皮后补一点清晰度，默认 0.1）
  --face-roi         人脸 ROI 模式（默认开；--no-face-roi 全局）
  --roi-scale 0.5    ROI 内处理分辨率缩放（0.5=半分辨率跑双边滤波，提速约4x，质量几乎无损）
  --crf 12           中间成品质（libx264 CRF；后续还要进 Concat 导 4K，12 足够）
  --quiet

退出码：0 成功；1 用法/输入错误；2 处理失败。
"""
import argparse
import json
import math
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import cv2
import numpy as np

from beauty.grind_skin import grindSkin
from beauty.whitening import make_whiter
from beauty.base_adjust import adjust_brightness_contrast_sharpen_saturation

YUNET_MODEL = os.path.join(HERE, "beauty", "models", "face_detection_yunet_2023mar.onnx")


def log(msg):
    print(f"· {msg}", flush=True)


def elliptical_mask(shape, cx, cy, rx, ry, feather=0.35):
    """椭圆羽化 mask（1=美颜区，0=原图区），feather 为边缘过渡带占比。"""
    h, w = shape[:2]
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    d = ((xx - cx) / max(rx, 1)) ** 2 + ((yy - cy) / max(ry, 1)) ** 2
    inner = 1.0 - feather
    m = np.clip((1.0 - d) / feather, 0.0, 1.0)  # d<inner² →1；d>1 →0
    return m[..., None]


class FaceTracker:
    """YuNet 人脸框跟踪：首帧检测，之后每 redetect_every 帧重检；丢脸则回退全局。"""

    def __init__(self, model_path, frame_size, redetect_every=30, score=0.6):
        self.ok = False
        self.redetect_every = redetect_every
        self.frame_idx = 0
        self.box = None  # (x, y, w, h)
        if not os.path.exists(model_path):
            log(f"YuNet 模型缺失（{model_path}），ROI 不可用，回退全局美颜")
            return
        try:
            self.det = cv2.FaceDetectorYN.create(
                model_path, "", frame_size, score_threshold=score
            )
            self.ok = True
        except Exception as e:  # noqa: BLE001
            log(f"YuNet 加载失败（{e}），回退全局美颜")

    def _detect(self, frame):
        self.det.setInputSize((frame.shape[1], frame.shape[0]))
        _, faces = self.det.detect(frame)
        if faces is None or len(faces) == 0:
            return None
        # 取面积最大的人脸（口播场景单人居中）
        best = max(faces, key=lambda f: f[2] * f[3])
        x, y, w, h = [int(round(v)) for v in best[:4]]
        return (x, y, w, h)

    def update(self, frame):
        if not self.ok:
            return None
        self.frame_idx += 1
        if self.box is None or self.frame_idx % self.redetect_every == 0:
            box = self._detect(frame)
            if box is not None:
                self.box = box
        return self.box

    def roi_rect(self, frame_shape, expand=1.6):
        """人脸框外扩 expand 倍并裁剪到画面内。"""
        if self.box is None:
            return None
        h, w = frame_shape[:2]
        x, y, bw, bh = self.box
        cx, cy = x + bw / 2, y + bh / 2
        rx, ry = bw * expand / 2, bh * expand / 2
        x0, y0 = max(0, int(cx - rx)), max(0, int(cy - ry))
        x1, y1 = min(w, int(cx + rx)), min(h, int(cy + ry))
        if x1 - x0 < 32 or y1 - y0 < 32:
            return None
        return (x0, y0, x1, y1, cx, cy, rx, ry)


def load_ranges(path):
    """读保留区间（源时间，秒）。

    支持两种输入：
      · subtitles_final.json —— {"keeps": [{"start": s, "end": e}, ...]}
      · 纯数组 [[s, e], ...]
    读不到返回 None（= 全片都做美颜，老行为）。
    """
    if not path:
        return None
    try:
        data = json.load(open(path, encoding="utf-8"))
    except Exception as e:  # noqa: BLE001
        log(f"⚠️ 读不到区间文件 {path}（{e}）——全片美颜")
        return None
    items = data.get("keeps") if isinstance(data, dict) else data
    if not items:
        return None
    out = []
    for k in items:
        try:
            if isinstance(k, dict):
                s, e = float(k.get("start", 0)), float(k.get("end", 0))
            elif isinstance(k, (list, tuple)) and len(k) >= 2:
                s, e = float(k[0]), float(k[1])
            else:
                continue
        except (TypeError, ValueError):
            continue
        if e > s:
            out.append((s, e))
    return out or None


def in_ranges(t, ranges, guard=0.05):
    """该时刻是否落在保留区间内（guard 是边界缓冲，避免切口处出现处理/未处理的硬边）。"""
    for s, e in ranges:
        if s - guard <= t < e + guard:
            return True
    return False


def beauty_frame(frame, args, lut_cache):
    """单帧美颜：磨皮+美白+基础调整（全局）。"""
    out = frame
    if args.whiten > 0:
        out = make_whiter.run(out[:, :, :3], args.whiten)
        out = np.ascontiguousarray(out)
    if args.grind > 0:
        out = grindSkin(out, grindDegree=3, detailDegree=1, strength=args.grind)
    if args.brightness or args.contrast or args.saturation or args.sharpen:
        out = adjust_brightness_contrast_sharpen_saturation(
            out,
            brightness_factor=args.brightness,
            contrast_factor=args.contrast,
            sharpen_strength=args.sharpen,
            saturation_factor=args.saturation,
        )
    return out


def main():
    ap = argparse.ArgumentParser(description="基础美颜预处理（OpenCV 纯算法）")
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--grind", type=float, default=1.5, help="磨皮强度 0-10")
    ap.add_argument("--whiten", type=int, default=5, help="美白强度 0-100")
    ap.add_argument("--brightness", type=float, default=0)
    ap.add_argument("--contrast", type=float, default=0)
    ap.add_argument("--saturation", type=float, default=0)
    ap.add_argument("--sharpen", type=float, default=0.1)
    ap.add_argument("--face-roi", action="store_true", default=True)
    ap.add_argument("--no-face-roi", dest="face_roi", action="store_false")
    ap.add_argument("--roi-scale", type=float, default=0.5, help="ROI 内处理缩放")
    ap.add_argument("--crf", type=int, default=12)
    ap.add_argument("--ranges", help="只对这些源时间区间做美颜（subtitles_final.json "
                                    "或 [[start,end],...]）。区间外原样透传——"
                                    "剪掉的段落不做无用的磨皮美白，省掉这部分 CPU")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args()

    if not os.path.exists(args.input):
        print(f"输入不存在: {args.input}", file=sys.stderr)
        return 1
    if args.grind <= 0 and args.whiten <= 0 and not (
        args.brightness or args.contrast or args.saturation or args.sharpen
    ):
        log("所有美颜参数为 0——直接复制输入（不重编码）")
        subprocess.run(["cp", args.input, args.output], check=True)
        return 0

    cap = cv2.VideoCapture(args.input)
    if not cap.isOpened():
        print(f"打不开视频: {args.input}", file=sys.stderr)
        return 1
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 0

    tracker = FaceTracker(YUNET_MODEL, (width, height)) if args.face_roi else None
    ranges = load_ranges(args.ranges)
    if ranges:
        log(f"只美颜保留区间：{len(ranges)} 段"
            f"（{sum(e - s for s, e in ranges):.1f}s / 全片 {total / max(fps, 1):.1f}s）")

    os.makedirs(os.path.dirname(os.path.abspath(args.output)) or ".", exist_ok=True)
    # 输入 0 = rawvideo 管道（美颜后画面）；输入 1 = 源文件（音频原样带过来，
    # 否则输出没有音轨，下游时间线只剩 BGM——2026-10-15 用户实测踩坑）
    ffmpeg_cmd = [
        "ffmpeg", "-y",
        "-f", "rawvideo", "-pix_fmt", "bgr24",
        "-s", f"{width}x{height}", "-r", f"{fps:.6f}", "-i", "-",
        "-i", args.input,
        "-map", "0:v:0", "-map", "1:a:0?",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", str(args.crf),
        "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k",
        "-movflags", "+faststart",
        "-loglevel", "error", args.output,
    ]
    proc = subprocess.Popen(ffmpeg_cmd, stdin=subprocess.PIPE)

    n = 0
    roi_frames = 0
    skipped = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        n += 1
        # 保留区间外：原样透传，不做磨皮/美白（2026-11-09 优化：
        # 剪掉的段落本来就要丢，白算一遍 CPU）
        if ranges and not in_ranges((n - 1) / fps, ranges):
            skipped += 1
            proc.stdin.write(frame.tobytes())
            continue
        box = tracker.update(frame) if tracker else None
        rect = tracker.roi_rect(frame.shape) if tracker else None
        if rect is not None:
            roi_frames += 1
            x0, y0, x1, y1, cx, cy, rx, ry = rect
            crop = frame[y0:y1, x0:x1]
            if args.roi_scale and args.roi_scale != 1.0:
                sw, sh = int(crop.shape[1] * args.roi_scale), int(crop.shape[0] * args.roi_scale)
                small = cv2.resize(crop, (sw, sh), interpolation=cv2.INTER_AREA)
                small = beauty_frame(small, args, None)
                beautied = cv2.resize(small, (crop.shape[1], crop.shape[0]),
                                      interpolation=cv2.INTER_LINEAR)
            else:
                beautied = beauty_frame(crop, args, None)
            m = elliptical_mask(crop.shape[:2], cx - x0, cy - y0, rx, ry)
            out_crop = (crop.astype(np.float32) * (1 - m)
                        + beautied.astype(np.float32) * m).astype(np.uint8)
            frame = frame.copy()
            frame[y0:y1, x0:x1] = out_crop
        else:
            frame = beauty_frame(frame, args, None)
        proc.stdin.write(frame.tobytes())
        if not args.quiet and total and n % 300 == 0:
            log(f"  {n}/{total} 帧（ROI 命中 {roi_frames}）")
    cap.release()
    proc.stdin.close()
    ret = proc.wait()
    if ret != 0:
        print("ffmpeg 编码失败", file=sys.stderr)
        return 2
    if not args.quiet:
        log(f"完成: {args.output}（{n} 帧，{fps:.2f}fps，{width}x{height}，ROI 命中率 "
            f"{roi_frames / max(n, 1) * 100:.0f}%"
            + (f"，跳过 {skipped} 帧（不在保留区间）" if skipped else "") + "）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
