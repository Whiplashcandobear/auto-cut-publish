# beauty/ — 基础美颜算法（vendored + 修复）

## 来源与许可证

| 文件 | 来源 | 许可证 |
|---|---|---|
| `grind_skin.py` | [billwuhao/ComfyUI_PortraitTools](https://github.com/billwuhao/ComfyUI_PortraitTools) `beauty/grind_skin.py`（原样 vendored） | Apache-2.0 |
| `base_adjust.py` | 同上 `beauty/base_adjust.py`（原样 vendored） | Apache-2.0 |
| `whitening.py` | 同上 `beauty/whitening.py`，**修复 LUT 索引 bug**（见文件头注释） | Apache-2.0 |
| `lut/lut_origin.png` | 同上 `beauty/lut/lut_origin.png`（512x512，8x8 的 64x64 tile 网格，64³ LUT 平铺图） | Apache-2.0 |
| `models/face_detection_yunet_2023mar.onnx` | [opencv/opencv_zoo](https://github.com/opencv/opencv_zoo) `models/face_detection_yunet`（HF 镜像下载，227KB，75,856 参数，i7-12700K 1.6ms/帧） | MIT |

## 算法说明（为什么选这套）

用户确认「基础美颜就可以」。这套是中文 CV 社区经典人像美颜三件套，纯 OpenCV、无神经网络、无 GPU 依赖：

1. **磨皮（grindSkin）**：边缘保留滤波（双边滤波 EPF）提取低频层，与原图按 opacity 融合——
   `dst = src*(1-op) + (src + 2*GaussBlur(EPF(src)-src))*op`。保边平滑，只平肌肤纹理不糊五官。
2. **美白（LUT）**：64³ 查找表整体映射 + 按强度与原图混合。
3. **基础调整**：亮度/对比度（convertScaleAbs）、饱和度（HSV）、锐化（unsharp 式 3x3 kernel 混合）。

人脸 ROI（可选）：YuNet 检测人脸框 → 外扩 1.6x → 椭圆羽化 mask → 美颜只在 ROI 内生效
（避免糊衣服/背景；检测失败自动回退全局）。

## 参数对齐

剪映八项美颜基准（磨皮14/美白4/匀肤5/清晰4/...）在本管线中的对应默认值见
`../beauty_filter.py` 的 argparse 默认值（grind≈1.5 / whiten≈5 起调，匀肤/清晰由
Portrait 滤镜或锐化参数补）。
