# 第三方组件与许可

本仓库自身代码采用 MIT（见 `LICENSE`），以下目录为内嵌 / 引入的第三方代码，各自保留原许可：

| 目录 | 许可 | 来源 |
|---|---|---|
| `transcribe/` | AGPL-3.0（见 `transcribe/LICENSE`） | 转录 / 审核 / 字幕脚本库 |
| `vendor/pyJianYingDraft-aoguai/` | Apache-2.0 | pyJianYingDraft（剪映草稿组装，支持剪映 6+ 的 draft_info.json） |
| `vendor/social-auto-upload/` | MIT（见目录内 LICENSE / NOTICE） | 精简自 dreammis/social-auto-upload，仅保留视频号上传链路 |
| `pipeline/render/beauty/` | 见 `NOTICE.md` | 中文 CV 社区经典人像美颜实现（OpenCV） |
| `bgm/` | 不自带音频；曲目来源与许可见 `bgm/README.md`、`bgm/sources.json` | Mixkit Stock Music Free License |
| `assets/rnnoise/` | 见上游 RNNoise（BSD-3-Clause） | 降噪模型 |

Concat 渲染引擎（jub0t/Concat）为外部依赖，不随本仓库分发，使用前请遵循其许可。剪映相关功能仅供个人学习使用。
