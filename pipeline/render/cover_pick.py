#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
cover_pick.py —— 封面选帧 v3（2026-11-09 晚）

v2 的教训（真片实测，必须记住）：
  v2 用「眼睛关键点邻域的拉普拉斯边缘方差」当睁眼判据。这个量测的是**细节多少**，
  而半闭眼的睫毛、双眼皮褶皱、镜片反光恰恰细节更多 —— 于是越是半闭眼分越高。
  这条片子 v2 选了 0.55s（半闭），我人工看图后仍误判成"睁眼"，用户一看就说是闭眼。
  v3 换成直接量**虹膜形状**：睁眼时虹膜是个完整的圆，半闭时被上眼皮切掉，只剩一条窄带。

判据（用户口径：眼睛睁开，最好闭嘴或微笑）：
  · 睁眼：眼框内最大暗团（虹膜+瞳孔）的 **高/宽**，取两眼较小值。
      睁眼 0.55~0.75；半闭 0.35~0.50；闭眼 < 0.30。阈值 0.42 以上才算"睁开"。
  · 闭嘴：嘴角矩形内「连续暗带高度」占比（张嘴时口腔/齿缝是暗的）
  · 清晰：人脸 ROI 拉普拉斯方差；脸宽占画面 ≥30%；亮度 50~210
  · 微笑：只作小幅加分（YuNet 5 点给不出可靠表情）

采样：0.3s 起，步进 0.2s，默认看到 20s。锚点（封面.json 的 time）只作**偏好**：
  在分数上给 ±1.5s 内一点点加成，绝不硬指定 —— 好帧常常不在锚点上。

兜底（三级，绝不崩管线）：
  ① 有"真睁开"的帧 → 按复合分取最高
  ② 一帧都没有（比如全程看提词器）→ 放宽到 0.35 并明确告警「未找到完全睁眼帧」
  ③ 检测不可用 / 采样失败 → 回退锚点

调试：候选前 8 帧拼成 3_审核/封面候选.jpg（带圆度/张嘴指标、绿框标选中），
      事后能回看凭什么选它 —— 这一步是 v2 栽过的坑，必须留痕。

用法（库）：
  from cover_pick import pick
  r = pick(video, anchor=3.0, sheet_out="<ws>/3_审核/封面候选.jpg")
  r["time"] / r["reason"] / r["metrics"]
命令行自测：
  python3 cover_pick.py <video> [--anchor 3.0] [--sheet out.jpg] [--json]
"""
from __future__ import annotations

import json
import os
import sys

import cv2
import numpy as np

_HERE = os.path.dirname(os.path.abspath(__file__))
_MODEL = os.path.join(_HERE, "assets", "face_detection_yunet_2023mar.onnx")
_det = None
_det_err = None

# 采样参数
T_START = 0.30
T_END = 20.0            # 20s 足够覆盖开场定神；再往后基本都在讲话
STEP = 0.20
ANCHOR_TOL = 1.5

# 判据阈值
EYE_OPEN_MIN = 0.42     # 虹膜高宽比：低于这个就是半闭/闭眼
EYE_RELAX_MIN = 0.35    # 全片都没有合格帧时的放宽底线
MOUTH_MAX = 0.12        # 张嘴暗带占比上限


def _detector():
    global _det, _det_err
    if _det is not None or _det_err is not None:
        return _det
    try:
        if not os.path.exists(_MODEL):
            raise FileNotFoundError(_MODEL)
        d = cv2.FaceDetectorYN_create(_MODEL, "", (320, 320))
        d.setScoreThreshold(0.5)
        d.setNMSThreshold(0.3)
        _det = d
    except Exception as e:
        _det_err = e
        _det = None
    return _det


def available():
    return _detector() is not None


def _iris(bgr, cx, cy, ied):
    """单只眼睛 → (虹膜高宽比, 填充率)。高宽比 ≈1 表示圆（睁眼），<0.5 表示被眼皮切成窄条。"""
    bw, bh = int(ied * 0.46), int(ied * 0.30)
    x0, y0 = int(cx - bw / 2), int(cy - bh / 2)
    roi = bgr[max(0, y0):y0 + bh, max(0, x0):x0 + bw]
    if roi.size < 80:
        return 0.0, 0.0
    g = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
    # 取最暗的 15% 当虹膜/瞳孔/睫毛（镜框在框外，不参与）
    thr = max(42, int(np.percentile(g, 15)))
    m = (g < thr).astype(np.uint8)
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    n, lab, st, cen = cv2.connectedComponentsWithStats(m, 8)
    h, w = g.shape
    best, bd = None, 1e9
    for i in range(1, n):
        if st[i, cv2.CC_STAT_AREA] < 45:
            continue
        d = abs(cen[i][0] - w / 2) + abs(cen[i][1] - h / 2) * 1.4
        if d < bd:
            bd, best = d, i
    if best is None:
        return 0.0, 0.0
    cw, ch = st[best, cv2.CC_STAT_WIDTH], st[best, cv2.CC_STAT_HEIGHT]
    fill = st[best, cv2.CC_STAT_AREA] / max(1.0, cw * ch)
    return float(ch / max(1.0, cw)), float(fill)


def _mouth(gray, p_r, p_l, face_w):
    """嘴角矩形 → (张嘴程度 0~1, 嘴宽/脸宽)。张嘴时中间是一条连续暗带。"""
    x1, y1 = int(p_r[0]), int(p_r[1])
    x2, y2 = int(p_l[0]), int(p_l[1])
    if x2 < x1:
        x1, x2, y1, y2 = x2, x1, y2, y1
    pad = max(2, int(face_w * 0.04))
    half_h = max(3, int(face_w * 0.11))
    cx, cy = (x1 + x2) // 2, (y1 + y2) // 2
    half_w = max(2, (x2 - x1) // 2 + pad)
    roi = gray[max(0, cy - half_h):cy + half_h, max(0, cx - half_w):cx + half_w]
    if roi.size == 0:
        return 0.0, 0.0
    thr = max(18.0, float(roi.mean()) * 0.55)
    rows = (roi < thr).mean(axis=1) > 0.35
    best = cur = 0
    for v in rows:
        cur = cur + 1 if v else 0
        best = max(best, cur)
    return float(best / max(1, len(rows))), float((x2 - x1) / max(1.0, face_w))


def frame_metrics(bgr):
    """单帧 → 指标 dict；检测不到人脸返回 None。"""
    det = _detector()
    if det is None:
        return None
    h, w = bgr.shape[:2]
    scale = 0.5 if max(h, w) > 1200 else 1.0
    small = cv2.resize(bgr, (int(w * scale), int(h * scale))) if scale != 1.0 else bgr
    sh, sw = small.shape[:2]
    det.setInputSize((sw, sh))
    _, faces = det.detect(small)
    if faces is None or len(faces) == 0:
        return None
    f = max(faces, key=lambda a: a[2] * a[3])
    if f.shape[0] < 14:
        return None
    x, y, fw, fh = [float(v) / scale for v in f[:4]]
    lm = f[4:14].reshape(-1, 2) / scale
    er, el, nose, mr, ml = lm

    ied = float(np.hypot(er[0] - el[0], er[1] - el[1]))
    rr, _ = _iris(bgr, er[0], er[1], ied)
    rl, _ = _iris(bgr, el[0], el[1], ied)
    eye = min(rr, rl)                      # 一只睁一只闭不算睁眼

    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    mouth_open, mouth_w = _mouth(gray, mr, ml, fw)

    fy0, fy1 = int(max(0, y)), int(min(h, y + fh))
    fx0, fx1 = int(max(0, x)), int(min(w, x + fw))
    roi = gray[fy0:fy1, fx0:fx1]
    if roi.size < 100:
        return None
    sharp = float(cv2.Laplacian(roi, cv2.CV_64F).var())
    bright = float(roi.mean())

    corner_y = (mr[1] + ml[1]) / 2.0
    lift = float((corner_y - nose[1]) / max(1.0, fh))
    smile = float(max(0.0, 0.0 - lift) * 8.0 + (mouth_w - 0.38) * 2.0)

    return {
        "face_w": fw, "face_ratio": fw / max(1.0, w),
        "eye": eye, "iris": eye,
        "mouth_open": mouth_open, "mouth_w": mouth_w,
        "sharp": sharp, "bright": bright, "smile": smile,
    }


def _sample(video, t_start, t_end, step):
    cap = cv2.VideoCapture(video)
    if not cap.isOpened():
        return [], None
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    total = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
    dur = total / fps if total else t_end
    end = min(t_end, max(t_start, dur - 0.1))
    out = []
    t = t_start
    while t <= end:
        cap.set(cv2.CAP_PROP_POS_MSEC, t * 1000.0)
        ok, fr = cap.read()
        if not ok:
            break
        m = frame_metrics(fr)
        if m:
            out.append((round(t, 2), m, fr))
        t = round(t + step, 3)
    cap.release()
    return out, fps


def _norm(vals):
    a = np.asarray(vals, dtype=np.float64)
    if a.size == 0:
        return np.array([])
    lo, hi = np.percentile(a, 10), np.percentile(a, 90)
    if hi - lo < 1e-6:
        return np.full_like(a, 0.5)
    return np.clip((a - lo) / (hi - lo), 0.0, 1.0)


def _sheet(cands, chosen_t, out_path, cols=4, tile_w=260):
    if not out_path or not cands:
        return
    tiles = []
    for t, m, fr in cands[:8]:
        h, w = fr.shape[:2]
        th = int(h * (tile_w / w))
        img = cv2.resize(fr, (tile_w, th))
        tag = f"{t:.2f}s iris{m['iris']:.2f} mouth{m['mouth_open']:.2f}"
        if abs(t - chosen_t) < 1e-6:
            cv2.rectangle(img, (0, 0), (tile_w - 1, th - 1), (60, 200, 60), 4)
            tag += "  <<"
        cv2.rectangle(img, (0, 0), (tile_w, 26), (0, 0, 0), -1)
        cv2.putText(img, tag, (6, 19), cv2.FONT_HERSHEY_SIMPLEX, 0.46,
                    (255, 255, 255), 1, cv2.LINE_AA)
        tiles.append(img)
    rows = (len(tiles) + cols - 1) // cols
    th = tiles[0].shape[0]
    sheet = np.zeros((rows * th, cols * tile_w, 3), np.uint8)
    for i, img in enumerate(tiles):
        r, c = divmod(i, cols)
        sheet[r * th:r * th + img.shape[0], c * tile_w:c * tile_w + tile_w] = img
    try:
        cv2.imwrite(out_path, sheet, [cv2.IMWRITE_JPEG_QUALITY, 88])
    except Exception:
        pass


def pick(video, anchor=3.0, sheet_out=None, t_start=T_START, t_end=None, step=STEP,
         verbose=True):
    """选封面帧。返回 dict：time / reason / metrics / candidates / eye_ok。"""
    anchor = float(anchor or 0.0)
    fail = {"time": anchor, "reason": "降级：检测不可用或采样失败，沿用锚点",
            "metrics": None, "candidates": 0, "eye_ok": False}
    if not available():
        return fail

    end = t_end if t_end is not None else max(T_END, anchor + 6.0)
    cands, _fps = _sample(video, t_start, end, step)
    if not cands:
        return fail

    pool = [(t, m, fr) for (t, m, fr) in cands
            if m["face_ratio"] >= 0.30 and 50 <= m["bright"] <= 210]
    if not pool:
        pool = cands

    sharp_n = _norm([m["sharp"] for _, m, _ in pool])
    face_n = _norm([m["face_ratio"] for _, m, _ in pool])

    def score_of(i, m, t):
        mouth_pen = max(0.0, m["mouth_open"] - MOUTH_MAX * 0.5) * 4.0
        near = 0.06 if abs(t - anchor) <= ANCHOR_TOL else 0.0   # 锚点只作小加成
        return (0.55 * min(1.0, m["iris"] / 0.70)
                + 0.15 * sharp_n[i] + 0.10 * face_n[i]
                + 0.05 * max(0.0, m["smile"])
                - 0.30 * mouth_pen + near)

    scored = [((score_of(i, m, t)), t, m) for i, (t, m, fr) in enumerate(pool)]
    scored.sort(key=lambda x: -x[0])

    # 硬卡阈值会在不同光线下把候选砍到只剩一帧（实测另一条片子只剩 1 帧，
    # 结果选了个歪头的）。改成软排序：虹膜圆度已经是最高权重，这里只记录达标与否。
    _, t, m = scored[0]
    eye_ok = m["iris"] >= EYE_OPEN_MIN
    if eye_ok:
        scope = "全窗口择优（锚点只作 ±%.1fs 偏好）" % ANCHOR_TOL
    elif m["iris"] >= EYE_RELAX_MIN:
        scope = "⚠️ 只找到半睁的帧（圆度 %.2f < %.2f），建议换素材或人工指定帧" % (
            m["iris"], EYE_OPEN_MIN)
    else:
        scope = "⚠️ 全片没找到像样的睁眼帧（最好只有 %.2f），强烈建议重拍开头" % m["iris"]
    reason = (f"{scope}：{t:.2f}s（虹膜圆度 {m['iris']:.2f}、张嘴 {m['mouth_open']:.2f}、"
              f"脸宽占 {m['face_ratio']*100:.0f}%、清晰 {m['sharp']:.0f}）")
    if verbose:
        print(f"· 封面选帧v3：{reason}")
        print(f"  候选 {len(cands)} 帧（{t_start:.1f}~{min(end, 1e9):.1f}s，步进 {step}s）")

    if sheet_out:
        by_t = {round(t0, 2): fr0 for (t0, _m, fr0) in cands}
        # 拼图按时间错开取前八：挨着的两帧长得一样，看八张一样的没意义
        tiles, used = [], []
        for s in scored:
            tt = round(s[1], 2)
            if tt not in by_t or any(abs(tt - u) < 1.0 for u in used):
                continue
            tiles.append((tt, s[2], by_t[tt]))
            used.append(tt)
            if len(tiles) >= 8:
                break
        _sheet(tiles, t, sheet_out)
        if verbose:
            print(f"  候选拼图：{sheet_out}")

    return {"time": float(t), "reason": reason, "metrics": m,
            "candidates": len(cands), "eye_ok": eye_ok}


def main():
    import argparse
    ap = argparse.ArgumentParser(description="封面选帧 v3（自测用）")
    ap.add_argument("video")
    ap.add_argument("--anchor", type=float, default=3.0)
    ap.add_argument("--sheet")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    r = pick(a.video, a.anchor, a.sheet)
    if a.json:
        print(json.dumps({k: v for k, v in r.items() if k != "metrics"},
                         ensure_ascii=False, indent=1))
    else:
        print(f"选中 {r['time']:.2f}s —— {r['reason']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
