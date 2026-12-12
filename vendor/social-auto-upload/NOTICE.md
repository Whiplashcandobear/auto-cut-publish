# 第三方代码说明（vendor）

## 来源

- 项目：**social-auto-upload**
- 上游：https://github.com/dreammis/social-auto-upload
- 许可证：**MIT**（见同目录 `LICENSE`）
- 本目录只内嵌了**视频号（微信视频号助手）一条链路**所需的最小子集。

## 内嵌了什么

| 路径 | 说明 |
|---|---|
| `conf.py` / `conf.example.py` | 运行配置（`BASE_DIR`、本地 Chrome 路径）。已按本机改为系统 Chrome |
| `uploader/__init__.py` | 含我们的 fork 补丁：`mkdir(exist_ok=True)` → 先判断再创建，绕开沙箱 shim 误报 |
| `uploader/base_video.py` | 上传器基类 |
| `uploader/tencent_uploader/` | 视频号上传实现（含我们 fork 的「存草稿」判据补丁） |
| `utils/` | 上游工具模块；tencent 链路实际只用到 `base_social_media.py` |
| `sau_video_upload.py` | **本项目自研**的精简 CLI，替代上游 `sau_cli.py` |
| `run_sau.sh` | **本项目自研**的启动包装（清沙箱环境变量） |
| `cookies/tencent_mom.json` | 账号登录态。**已被 .gitignore 忽略，绝不提交** |

## 为什么不用上游的 sau_cli.py

上游 CLI 启动即 import 全部 10 个平台上传器（baijiahao / alipay / bilibili / youtube /
kuaishou / weibo / hupu / xiaohongshu …），连带把 numpy、cv2、playwright、yt-dlp 等
80+ 项依赖全部拉进来。我们只发视频号——实测依赖闭包里**唯一的第三方包是 patchright**。

因此改为自研精简 CLI，参数与上游 `sau tencent ...` 保持一致以便对照。

## 为什么以前依赖外部克隆而不是内嵌

早期是直接引用 `/Volumes/GreatWall/project/social-auto-upload`（449M，其中 439M 是 .venv），
既有依赖倒置（我们自己写的 `glue_publish.py` 反而放在别人仓库里，还写死路径指回我们工作区），
也让本项目无法独立分发。现在统一内嵌，外部克隆可以删除。

## 升级上游时的做法

1. 从上游（或我们的 fork 分支 `koubo-fork`）取 `uploader/tencent_uploader/`、`utils/`、`conf.py`
2. 重新应用两处 fork 补丁（存草稿判据、mkdir exist_ok）
3. 变更记入 `CHANGELOG` 或提交信息
