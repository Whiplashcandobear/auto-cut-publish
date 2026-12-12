"""
封面选帧的"睁眼/有人脸"检测（2026-10-24 新增，双渲染路径共用）。

背景：智能选帧的"中央区域灰度突变"对闭眼不敏感——眼睛在中央大区域占比小，
闭眼灰度变化被稀释；且 0.5s 步长下闭眼常持续多帧，相邻采样帧同样闭眼，
突变不突出（实测闭眼帧 1.30s 中央突变仅 1.7，照样被选中）。
本模块用 OpenCV FaceDetectorYN（YuNet）做两件事：
  1) 人脸检测：低头/闭眼/转头/入画中/手挡脸 → 检不出人脸 → 帧不可用（硬淘汰信号）
  2) 眼部关键点邻域边缘：睁眼时虹膜/睫毛边缘强（拉普拉斯方差高），
     闭眼/眨眼时眼睑平滑（方差低）→ 睁眼度判据

模型：pipeline/render/assets/face_detection_yunet_2023mar.onnx（约 230KB，惰性加载单例）。
模型缺失/加载失败 → face_eye_metrics 返回 None，调用方优雅降级回原有打分，绝不崩管线。
"""
import os
import cv2

_MODEL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets", "face_detection_yunet_2023mar.onnx")
_det = None
_det_err = None
# 眼部关键点邻域半径（原图像素；视频 1080 宽，脸约占 500-700px，眼睛约 40-60px）
_EYE_R = 16
# 检测用缩放（大脸/竖屏下缩小到 0.5 更稳）
_DETECT_SCALE = 0.5
# YuNet 默认 score_threshold=0.9 对大脸/戴眼镜场景过高（实测 0.5 可检出）
_SCORE_THRESHOLD = 0.5


def _detector():
    global _det, _det_err
    if _det is not None or _det_err is not None:
        return _det
    try:
        if not os.path.exists(_MODEL):
            raise FileNotFoundError(_MODEL)
        det = cv2.FaceDetectorYN_create(_MODEL, "", (320, 320))
        det.setScoreThreshold(_SCORE_THRESHOLD)
        det.setNMSThreshold(0.3)
        _det = det
    except Exception as e:
        _det_err = e
        _det = None
    return _det


def available():
    """模型/检测器是否可用（决定是否启用睁眼硬过滤）。"""
    return _detector() is not None


def face_eye_metrics(img):
    """BGR 全帧 → (face_w, face_h, 眼部边缘均值) 或 None（无人脸/模型不可用）。

    - 缩小到 _DETECT_SCALE 检测，关键点坐标按比例还原到原图
    - YuNet 5 关键点顺序：[右眼, 左眼, 鼻尖, 右嘴角, 左嘴角]
    - 眼部边缘 = 两只眼睛关键点 16px 邻域的拉普拉斯方差均值（睁眼高、闭眼低）
    """
    det = _detector()
    if det is None:
        return None
    h, w = img.shape[:2]
    s = _DETECT_SCALE
    small = cv2.resize(img, (int(w * s), int(h * s)))
    sh, sw = small.shape[:2]
    det.setInputSize((sw, sh))
    try:
        ok, faces = det.detect(small)
    except Exception:
        return None
    if not ok or faces is None or len(faces) == 0:
        return None
    f = faces[0]
    kp = (f[4:14].reshape(5, 2) / s).astype(int)
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    vals = []
    for (x, y) in kp[:2]:
        x0, y0 = max(0, int(x) - _EYE_R), max(0, int(y) - _EYE_R)
        x1, y1 = min(w, int(x) + _EYE_R), min(h, int(y) + _EYE_R)
        zone = gray[y0:y1, x0:x1]
        if zone.size == 0:
            continue
        vals.append(float(cv2.Laplacian(zone, cv2.CV_64F).var()))
    if not vals:
        return None
    return float(f[2] / s), float(f[3] / s), sum(vals) / len(vals)
