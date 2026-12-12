# 上手与前置条件

按顺序走一遍，大约 10 分钟。中途任何一步不确定，先跑 `bash doctor.sh` 看缺什么。

```bash
bash doctor.sh          # 环境自检：✅ 通过 / ⚠️ 可选未配 / ❌ 必需缺失（附修复命令）
```

---

## 0. 一张表看清依赖

| 环节 | 必需 | 可选 / 替代 |
|---|---|---|
| 转录 | 火山引擎语音识别 API key（付费，按量计费） | — |
| 剪辑核心 | ffmpeg / ffprobe、Node ≥ 18、Python ≥ 3.10 + venv | — |
| 渲染 · 路径 A | 剪映专业版（人工点导出） | 换路径 B |
| 渲染 · 路径 B | `concat-cli`（Rust 工具链编译） | 换路径 A |
| 文案 | 无 | 飞书多维表格（推荐）／本地 `.md` / `.txt` / `.docx` |
| 字幕 / 封面 | 无（Agent 在环决策 + 本地脚本） | — |
| BGM | 无 | `build_library.py` 下载免费曲库 |
| 发布 · 视频号 | **ego lite**（默认引擎） | **sau 备选**：patchright + 扫码登录 cookie，不装 ego 也能发 |
| 发布 · 抖音 | ego lite | — |
| 发布 · 小红书 | ego lite | sau 备选（`--xhs-mode sau`，稳定性弱于 ego） |
| 手机审核页 | 无 | 自托管 `deploy/`（Linux + nginx + systemd） |

> 一句话结论：**剪辑 / 出片不需要任何浏览器**；**视频号自动发布要么装 ego lite（推荐），要么用 sau 备选（扫码登录）**；**抖音 / 小红书目前依赖 ego lite**。

---

## 1. 系统依赖

```bash
# macOS
brew install ffmpeg
# Ubuntu / Debian
sudo apt install -y ffmpeg
```

Node ≥ 18（推荐 22）、Python ≥ 3.10。检查：

```bash
ffmpeg -version && node -v && python3 -V
```

## 2. Python 依赖

```bash
bash setup.sh
```

做的事：建 `.venv` → 装 `pymediainfo imageio cryptography opencv-python-headless` → 装发布层依赖 `patchright loguru qrcode`（视频号 sau 链路要用）→ 提示没装的 cargo / 剪映。

> 想复用已有的 venv：`PYTHON_BIN=/path/to/python bash setup.sh`，运行时也设同一个 `PYTHON_BIN`。

## 3. 转录 key（必需）

1. 注册火山引擎：https://console.volcengine.com/
2. 开通「语音技术 / 录音文件识别」，拿到 API Key
3. 写进 `.env`：

```bash
cp .env.example .env
# 编辑 .env：VOLCENGINE_API_KEY=你的key
```

成本参考：一段 3 分钟口播，转录耗时 ≈ 20–30 秒，计费按音频时长（以火山当前价目为准）。

## 4. 选渲染路径

### 路径 A · 剪映（最省事，推荐第一次用）

1. 安装剪映专业版（macOS 应用名 `VideoFusion-macOS.app`）
2. `.env` 里保持 `RENDER=jianying`
3. 跑完 final 阶段后打开剪映，找到草稿 `<视频名>_自动粗剪`，检查后点「导出」
4. 导出位置选 `~/Movies/<草稿名>/`，告诉 Agent「导出了」，后续自动接发布

### 路径 B · Concat（全自动、可 4K）

需要 Rust：

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
bash pipeline/render/setup_concat.sh      # 编译 / 安装 concat-cli
```

之后用 `RENDER=concat` 显式启用。先跑冒烟确认引擎可用：

```bash
.venv/bin/python pipeline/tools/smoke_concat.py
```

## 5. 可选：BGM 曲库

仓库**不带音频文件**（版权原因）。首次使用下载并归一响度：

```bash
python3 pipeline/bgm/build_library.py
```

曲子来自 Mixkit（免费商用），清单在 `bgm/sources.json`，可以换成自己的曲子。

## 6. 可选：文案表（飞书多维表格）

不做也能用——会按「本地文件 → ASR-only」降级。想要"逐字稿即真相源"的体验就配：

```bash
cp pipeline/feishu/feishu_config.example.json pipeline/feishu/feishu_config.json
```

填 `base_token`（表格 URL 里 `/base/` 后那段）、`table_id`（`tbl` 开头），以及列名映射（默认：文案 / 已拍摄 / 是否发布 / 已剪辑 / 选题标题 / 候选标题 / 封面文案）。

不配飞书时的替代：把文案 `.md` / `.txt` 放在视频旁边（或 `LOCAL_SCRIPT=<文件>` 指定），analysis 阶段会自动匹配。

## 7. 发布 · 视频号

视频号有两条引擎，二选一：

### 7A. ego lite（默认，推荐）

1. 下载安装 ego lite：https://lite.ego.app/
2. 打开 app 完成 onboarding；装好后终端里应能用 `ego-browser`：

```bash
ego-browser nodejs -e 'console.log("ok")'
```

3. 在 ego lite 里登录一次视频号（创作者中心），之后脚本复用这个浏览器身份
4. 首次发布时脚本若需要登录，会通过 `task.handOff()` 把控制权交给你，登录完点「交还给 agent」即可继续

### 7B. sau 备选（不想装 ego lite）

sau = 内嵌的 social-auto-upload 精简链路（patchright 驱动本机 Chrome + cookie）。`setup.sh` 已装 patchright。

```bash
# 1) 扫码登录一次（会打开浏览器显示二维码，用视频号管理员微信扫码）
bash vendor/social-auto-upload/run_sau.sh login --account default --no-headless

# 2) 验证 cookie
bash vendor/social-auto-upload/run_sau.sh check --account default

# 3) 发布时指定引擎
bash pipeline/publish/run_publish_all.sh <工作区>/剪口播 --video <成片> --spx-mode sau
```

说明：

- 账号名对应 `vendor/social-auto-upload/cookies/tencent_<账号>.json`，默认 `default`，可用 `SAU_ACCOUNT=<名字>` 改
- 会用本机 Chrome（自动探测；找不到就 `CHROME_PATH=/path/to/chrome`，或 `patchright install chromium`）
- cookie 会过期，过期后重跑一次 `login`
- 默认无头运行，排障时加 `--no-headless` 看界面

## 8. 发布 · 抖音 / 小红书

两者目前**只支持 ego lite 引擎**（小红书有 `--xhs-mode sau` 备选，但稳定性弱于 ego）：

- 安装 ego lite（见 7A）
- 在 ego lite 里分别登录抖音创作者中心 / 小红书创作服务平台
- 抖音默认走「预填」模式：把视频、标题、描述、标签填好，停在发布页等你确认（不占用「暂存离开」槽位）

## 9. 多账号

一个账号对应一个浏览器身份（ego 里叫 Profile / sau 里一份 cookie）：

```bash
cp pipeline/publish/accounts.example.json pipeline/publish/accounts.json
# 编辑：账号名 → 各平台 Profile
bash pipeline/publish/run_publish_all.sh <工作区>/剪口播 --video <成片> --account 主号
bash pipeline/publish/run_publish.sh --list-accounts     # 查看已配置账号
```

不指定 `--account` 时走单账号自动探测，行为与旧版一致。

## 10. 第一次完整跑通（建议顺序）

```bash
bash doctor.sh                                                   # 1. 环境自检
RUN_STAGE=analysis bash pipeline/run_cut.sh ~/Downloads/试拍.mp4   # 2. 转录 + 分析
# 3. Agent 介入：写 2_分析/字幕断句.json、speech_errors.json、封面.json
#    自检：node pipeline/cut/validate_decisions.js <工作区>/剪口播
RUN_STAGE=final bash pipeline/run_cut.sh ~/Downloads/试拍.mp4      # 4. 出草稿 / 出成片
.venv/bin/python pipeline/qc.py <工作区>/剪口播                    # 5. QC
bash pipeline/publish/preflight.sh <工作区>/剪口播                 # 6. 发布预检
bash pipeline/publish/run_publish_all.sh <工作区>/剪口播 --video <成片>  # 7. 存草稿
```

默认是**存草稿**；确认内容无误再在平台侧点发布，或在命令里加 `--publish` 直接发。

---

## 常见问题

**`ego-browser` 找不到 / 发布卡住**
装 ego lite 并先打开一次；`run_publish.sh` 会自动拉起并做连接自愈，但如果 app 被系统权限拦住（辅助功能 / 屏幕录制），需要手动授权一次。

**视频号上传一直转圈**
sau 链路的判据是预览卡「取消上传」消失并变「删除」才算传完；大文件 4K 上传 1–2 分钟属正常，别按体积自己估。

**剪映草稿打不开 / 报「内容已损坏」**
退出剪映后重跑 final（会 `--install` 全新注册）。**剪映运行中重装草稿会写坏草稿**。

**字幕里有错字**
字幕文本以文案逐字稿为准；错字一般是 ASR 认错，改 `2_分析/错别字更正.json` 后跑 `merge_corrections.js` 再重出，别直接手改最终字幕。

**没有文案也想剪**
可以，走 ASR-only：先读 `背景资料/<创作者>.md` 的 `misreads` 做术语纠错，再让 Agent 语义断句。但重说 / 漏剪风险高于有文案的场景。
