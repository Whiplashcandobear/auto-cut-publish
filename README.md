# 口播自动剪辑发布（auto-cut-publish）

把一条口播原片自动剪成可以直接发布的成片：**转录 → 文案匹配 → 智能粗剪 → 逐字校验的断句字幕 → 美颜 / 降噪 / 人声美化 / BGM → 4K 成片 + 封面 → 三平台发布（视频号 · 抖音 · 小红书）**。

这是一个 **Agent 在环（Agent-in-the-loop）** 的剪辑 skill：机械环节（文本对齐、逐字校验、时间轴计算、渲染、上传）全部由代码完成；语义决策（哪句是口误、哪里该断句、封面标题写什么）由执行本 skill 的大模型 Agent 直接判断，并被"逐字硬校验"约束住——**Agent 的判断必须落到词表，落不到就 FAIL**。

> 通用版：不绑定任何具体创作者或账号。IP 名、方言词表、ASR 易错点都放在每创作者一份的背景资料里；飞书表格、账号表、审核服务全部可选。

## 它解决什么问题

人工剪一条口播，时间几乎全花在四件事上：删口误重说、挑气口、打字幕、配乐。这套管线把这四件事自动化，并把"剪得对不对"变成可校验的报告：

- **删口误**：有文案时逐段比对"说出口但文案没有"的片段；没文案时按语义自检。句中重说（同一句说两遍、第一遍说错）用能量验证 + 双向边界验证，删第一遍留第二遍。
- **字幕**：以文案为唯一文本源，逐字对齐语音词表，覆盖率和漏字数硬性卡在 100% / 0；断句按语义分行，不按字数硬切。
- **出片**：美颜八项 + 音频降噪 / 人声美化 + BGM 自动 duck，响度归一到 -15 LUFS、真峰 ≤ -1.0 dBTP。
- **质检**：14 项 PASS / WARN / FAIL + "剪掉了什么"对照表，不合格不交付。

## 架构

```
原视频 → 转录（火山引擎 ASR）→ 文案匹配（飞书表 → 本地文件兜底 → ASR-only）
      → 词级更正映射 → 分析（静音 / 口癖）→ computeFinalKeeps 粗剪（词边界保护 + 喘气余量）
      → Agent：口误复核 + 断句决策（逐字硬校验）→ 最终字幕（字符级对齐）
      → 渲染：剪映草稿（人工导出） 或 Concat 项目（全 CLI 4K + 封面）
      → QC（14 项）→ 发布（视频号 / 抖音 / 小红书）
```

渲染有两条路径：

| 路径 | 说明 | 适用 |
|---|---|---|
| **A · 剪映** | 生成全配置草稿（美颜 / 字幕 / 降噪 / BGM 全部灌好），装进剪映草稿库，人工点导出 | 电脑端、要当场手改 |
| **B · Concat** | 自己算时间线，`concat-cli` 无头渲染 4K，可接自托管手机审核页 | 无人值守 / 远程审核 / 要 4K |

两条路径共用同一份 analysis 产物与 Agent 决策，换了路径不用重跑转录。

## 前置条件（先看这个）

**剪辑 / 出片不需要任何浏览器**；**发布需要浏览器身份**，而且三个平台不一样：

| 环节 | 必需 | 可选 / 替代 |
|---|---|---|
| 转录 | 火山引擎 ASR API key（付费，按音频时长计费） | — |
| 剪辑核心 | ffmpeg / ffprobe、Node ≥ 18、Python ≥ 3.10 | — |
| 渲染 · 路径 A | 剪映专业版（人工点导出） | 换路径 B |
| 渲染 · 路径 B | `concat-cli`（要 Rust 工具链，`setup_concat.sh` 一键装） | 换路径 A |
| 文案 | 无 | 飞书多维表格 / 本地 `.md`、`.txt`、`.docx` |
| BGM | 无 | `build_library.py` 下载免费曲库（仓库不带音频） |
| **发布 · 视频号** | **ego lite**（默认引擎，[https://lite.ego.app/](https://lite.ego.app/)） | **不装 ego 也行**：`--spx-mode sau`，patchright + 一次扫码登录 |
| **发布 · 抖音** | **ego lite** | —（sau 链路未覆盖抖音） |
| **发布 · 小红书** | **ego lite** | `--xhs-mode sau` 备选（稳定性弱于 ego） |
| 手机审核页 | 无 | 自托管 `deploy/`（Linux + nginx + systemd） |

> 为什么发布依赖 ego lite：发布不是调平台 API，而是**用你已登录的真实浏览器去操作创作者中心**（上传、填标题、设封面、存草稿）。ego lite 提供这个浏览器身份，脚本通过 `ego-browser` CLI 驱动它——所以它要求 app 在运行、且各平台在 app 里登录过一次。视频号的 sau 备选则是另一条路：patchright 起本机 Chrome，用扫码得到的 cookie 登录。

**完整安装步骤与排障**见 [`docs/SETUP.md`](docs/SETUP.md)；装完先跑一次自检：

```bash
bash doctor.sh          # ✅ 通过 / ⚠️ 可选未配 / ❌ 必需缺失（每条都附修复命令）
bash doctor.sh --render concat   # 按 Concat 路径判定
```

## 安装（约 10 分钟）

```bash
bash setup.sh                 # 建 .venv、装 Python 依赖（含发布层 patchright/loguru）
cp .env.example .env          # 填 VOLCENGINE_API_KEY（转录必填，https://console.volcengine.com/）
bash doctor.sh                # 确认必需项齐全
```

按需再装：

1. **渲染**：路径 A 装剪映专业版；路径 B 跑 `bash pipeline/render/setup_concat.sh`（需 `cargo`）
2. **BGM**：`python3 pipeline/bgm/build_library.py`
3. **文案表（可选）**：`cp pipeline/feishu/feishu_config.example.json pipeline/feishu/feishu_config.json` 填 `base_token` / `table_id` / 列名；不配就走本地文案 / ASR-only
4. **发布（视频号）**：二选一
   - 装 ego lite → 终端能跑 `ego-browser nodejs -e 'console.log(1)'` → 在 app 里登录一次视频号
   - 或 sau 备选：`bash vendor/social-auto-upload/run_sau.sh login --account default --no-headless`（扫码）
5. **发布（抖音 / 小红书）**：装 ego lite 并分别登录对应创作者中心
6. **多账号（可选）**：`cp pipeline/publish/accounts.example.json pipeline/publish/accounts.json` 填账号 → Profile
7. **手机审核页（可选）**：见 `deploy/README.md`

## 使用

交给执行本 skill 的 Agent（触发词：剪口播 / 批量剪辑 / 全自动剪辑 / 发布），或者手动跑：

```bash
# 1. 机械分析（转录 + 文案匹配 + 分析 + 口癖剔除）
RUN_STAGE=analysis bash pipeline/run_cut.sh <视频> [输出根目录]

# 2. Agent 介入：读 2_分析/决策输入.md，写 speech_errors / 错别字更正 / 字幕断句 / 封面
#    然后自检：node pipeline/cut/validate_decisions.js <工作区>/剪口播

# 3A. 出剪映草稿
RUN_STAGE=final bash pipeline/run_cut.sh <视频> [输出根目录]

# 3B. 或出 Concat 4K（需审核页服务或手动 apply_review）
RENDER=concat RUN_STAGE=final bash pipeline/run_cut.sh <视频> [输出根目录]

# 4. QC
.venv/bin/python pipeline/qc.py <工作区>/剪口播

# 5. 发布（默认存草稿，确认后再发）
bash pipeline/publish/preflight.sh <工作区>/剪口播            # 预检：成片 / 封面 / 标题 / 登录态
bash pipeline/publish/run_publish_all.sh <工作区>/剪口播 --video <成片>

#    只发视频号且用 sau 引擎（不装 ego lite 时）：
bash pipeline/publish/run_publish_all.sh <工作区>/剪口播 --video <成片> --platform 视频号 --spx-mode sau
#    直接发布而不是存草稿：加 --publish
```

批量：`bash pipeline/cut/run_batch.sh <视频文件夹>` 先逐条跑 analysis，再逐条做第 2 步。

### 发布引擎怎么选

| 平台 | 默认 | 备选 | 登录态在哪 |
|---|---|---|---|
| 视频号 | ego lite（真实浏览器） | `--spx-mode sau`（patchright + cookie） | ego：app 内登录；sau：`run_sau.sh login` 扫码 |
| 抖音 | ego lite（预填模式，停在发布页等你确认） | — | ego lite 内登录 |
| 小红书 | ego lite | `--xhs-mode sau` | ego lite 内登录 |

发布成功与否以**平台侧可观测状态**为准（例如视频号预览卡「取消上传」消失变「删除」= 传完），脚本不会把"没报错"当成功。

## 输出目录

默认 `~/Desktop/剪口播输出`（`KOUBO_OUTPUT_ROOT` 可改）。**每条视频一个工作区** `<时间戳>_<视频名>/`，里面：

```
素材/            源视频副本（默认从原位置剪切进来，避开微信容器等受限路径）
剪口播/
  1_转录/        逐字稿、词表、文案匹配结果
  2_分析/        分析、决策输入、Agent 的决策文件
  3_审核/        最终字幕、审查报告、QC 报告
  4_发布包/      成片、封面、平台标题
```

## 关键质量基准

- **语义剪辑**：以文案为基础、识别稿为参考，Agent 判整句口误 / 句中重说 / 碎片去留，再落机械规则——不是纯程序化粗剪
- **字幕**：黑字白框，垂直位置 `transform_y=-0.55`（避开平台底部 UI），覆盖 100% / 漏字 0
- **封面**：智能选帧（跳开场动作区，按亮度 / 清晰度 / 中央区域突变打分，自动避开闭眼、手入镜、转头），Agent 再目检；标题第一人称 ≤14 字、3 条候选
- **音频**：整片 EQ + 响度归一 -15 LUFS，BGM 按实测 LUFS 自动 duck
- **剪映草稿**：`--install` 会先退出剪映再全新注册；剪映运行中重装会写坏草稿

## 目录

| 路径 | 说明 |
|---|---|
| `docs/SETUP.md` | **上手 / 前置条件 / 排障**（装什么、怎么登录、常见问题） |
| `doctor.sh` | 环境自检（缺什么、怎么补） |
| `SKILL.md` | Agent 执行手册（完整流程与红线） |
| `pipeline/run_cut.sh` | 单视频编排器（analysis / final / publish 三阶段） |
| `pipeline/cut/` | 语义剪辑：批量入口、差异清单、更正映射、术语审计、决策校验 |
| `pipeline/render/` | 渲染层：Concat 时间线、封面、交付渲染、美颜 |
| `pipeline/review/` | 审核环：打包审核包、回灌出片、后审、复检、收件站 |
| `pipeline/publish/` | 发布层：预检、三平台、多账号、批量预填 |
| `pipeline/feishu/` | 飞书读写（可选）：文案匹配、本地文案补录、状态回写、群通知 |
| `pipeline/bgm/` | 曲库构建与读取 |
| `pipeline/legacy_jianying/` | 剪映草稿路径 |
| `transcribe/` | 转录 / 审核 / 字幕脚本库（AGPL-3.0） |
| `vendor/social-auto-upload/` | 视频号上传精简链路（MIT，内嵌自 dreammis/social-auto-upload） |
| `vendor/pyJianYingDraft-aoguai/` | 剪映草稿组装库（Apache-2.0） |
| `deploy/` | 可选的手机审核服务部署 |
| `references/` | 各模块深度文档 |
| `bgm/` | 曲库登记（音频不入库） |
| `背景资料/` | 创作者档案模板（IP 名 / 方言 / ASR 易错点） |

## 许可

- 本仓库自身代码：MIT
- `transcribe/`：AGPL-3.0（保留原许可）
- `vendor/pyJianYingDraft-aoguai/`：Apache-2.0（保留原许可）
- `vendor/social-auto-upload/`：MIT（保留原许可与 NOTICE）
- BGM：仅登记来源（Mixkit Stock Music Free License），音频文件不随仓库分发
- 剪映草稿功能仅供个人学习；商用请遵循上游各项目许可条款

## 第三方组件

内嵌 / 引入的第三方代码与许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
