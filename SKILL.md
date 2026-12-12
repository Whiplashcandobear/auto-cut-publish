---
name: 口播自动剪辑发布
description: 口播视频全自动剪辑与发布。两条渲染路径：路径 A 剪映（生成全配置草稿，人工点导出）、路径 B Concat（全 CLI 出 4K，可接手机审核页）。含火山 ASR 转录、文案匹配（飞书 / 本地文件 / ASR-only 三级兜底）、Agent 语义剪辑（整句口误、句中重说、碎片判定）、逐字校验的断句字幕、美颜 / 降噪 / 人声美化 / BGM、封面选帧、QC 体检、三平台（视频号 / 抖音 / 小红书）发布。触发词：剪口播、批量剪辑、全自动剪辑、自动发布、出片、发布到三平台。
---

# 口播自动剪辑发布

把口播原片剪成成片并发布。**先选路径，再动手。**

## 0. 先选路径

| | 路径 A · 剪映 | 路径 B · Concat |
|---|---|---|
| 场景 | 电脑端，人在场，当场看 / 改 | 无人值守或手机远程审核 |
| 人工介入 | 草稿装库 → 人工审改 → 人工点导出 | 手机审核页看两次（初剪审核 + 成片复检） |
| 渲染 | 剪映导出（分辨率取决于剪映版本 / 会员），**必须人工点导出** | 管线自算，`finalize_concat` 直出 4K / 10bit，全程 CLI |
| 出片入口 | `RUN_STAGE=final` | `apply_review.js` |
| 细节 | → `references/jianying.md` | → `references/concat.md` |

### 0.1 路由判据（按优先级从上到下）

1. **用户显式指定** → 听用户的（"走剪映" / "要审核链接" / "要 4K"）。
2. **视频是在当前会话里直接发过来的**（本地路径、拖进对话，用户就坐在电脑前）→ **默认走 A**：他要的是当场能看、能进剪映手改的草稿，这条链路最短。不要不打招呼默认 B。
3. **收件站上传 / 群里发片 / Agent 自动接片 / 用户在手机上审** → **B**（审核页、复检页、三平台发布都挂在 B 上）。
4. 判不准 → **问一句再动手**，不要靠猜。

**换路径不用重做**：analysis + 语义决策（`speech_errors` / `错别字更正` / `字幕断句` / `封面` / 边界 `decisions`）是两条路径共用的产物。
已按 B 跑到审核包、想改走 A，直接在同一个工作区 `RUN_STAGE=final bash pipeline/run_cut.sh <工作区>/素材/<原片> <输出根>` 装剪映草稿即可，**不重跑转录、不丢删改决策**。

## 1. 环境（勿改）

`PIPELINE_ROOT` = 本 SKILL.md 所在目录，所有脚本用自身位置定位，**不要写死绝对路径**。

```bash
SKILL="$PIPELINE_ROOT"
W="<工作区>/剪口播"                # 工作区 = $KOUBO_OUTPUT_ROOT/<时间戳>_<视频名>/
VIDEO="<工作区>/素材/<源文件名>"    # run_cut.sh 会把源文件剪切/复制到工作区 素材/
TRANSCRIBE_DIR="$PIPELINE_ROOT/transcribe"
```

- Python：`$PIPELINE_ROOT/.venv/bin/python`；Node：系统 node（≥18，推荐 22）
- 输出根：`$HOME/Desktop/剪口播输出`（`KOUBO_OUTPUT_ROOT` 可改，命令行第 2 参数优先）
- **文案来源三级兜底**：① 飞书多维表格（可选集成）→ ② **本地文件夹兜底** → ③ ASR-only。
  本地兜底自动搜**源视频所在文件夹**与**当前目录**（递归 ≤2 层）的 `.md/.txt/.docx`，用识别稿比对挑对应那篇；
  可用 `LOCAL_SCRIPT=<文案文件>` / `LOCAL_SCRIPT_DIR=<目录>` 直接指定，`LOCAL_SCRIPT_SEARCH_CWD=0` 关掉当前目录扫描。
  命中后照常写 `1_转录/feishu_script.json`（多一个 `source:"local"`），下游无感。
  飞书未配置（缺 `pipeline/feishu/feishu_config.json`）时相关脚本自动跳过，不影响主链路。
- 渲染链：环境变量 `RENDER` > `.env` 的 `RENDER` > 默认 `jianying`。**必须显式 `RENDER=concat` 才走 B**，不要靠猜
- 素材本地化：源视频默认**剪切**到工作区 `素材/`（同卷 rename，不占额外空间），下游一律引用副本。`LOCALIZE_MODE=copy` 保留原位；`LOCALIZE_SOURCE=0` 关闭（不推荐）
- 每个工作区有 `state.json`（`pipeline/state.js`）：`stage`/`title`/`render`/`review`/`publish`。判断"做到哪一步"先看它，**不要靠 `ls -dt` 猜**

### 耗时参照（判断是不是卡住了）

| 步骤 | 经验耗时 | 卡死阈值 |
|---|---|---|
| 转录（火山 API） | ≈ 0.15× 视频时长 | 3× |
| 美颜预处理 | ≈ 0.7× 视频时长（只处理保留区间） | 2.5× |
| Concat 4K finalize | 0.9–1.5× 时长（硬件编码） | 3× |
| 音频整片后处理 | ≈ 0.5× 时长 | 2× |
| 三平台上传 | 500MB / 4K 单平台 ≈ 1 分钟 | 单平台 > 5min |

## 2. 执行前核对（30 秒）

先跑自检（缺什么会直接给修复命令）：

```bash
bash $PIPELINE_ROOT/doctor.sh            # 必需项：ffmpeg / node / python / .venv / 火山 key / 渲染引擎
```

再逐项确认：

1. `ls $PIPELINE_ROOT/pipeline/run_cut.sh` 存在？不存在 = skill 没装对，重新安装，**不要猜别的路径**
2. `$PIPELINE_ROOT/.venv/bin/python` 存在？不存在 → `bash setup.sh`（或设 `PYTHON_BIN` 复用已有 venv）
3. `$PIPELINE_ROOT/.env` 含 `VOLCENGINE_API_KEY`？没有 → `cp .env.example .env` 填 key
4. 路径 A 还要确认剪映没在用（`--install` 会自动退出剪映，但先确认没有未保存编辑）
5. 向用户确认视频路径（对话直发 / 任意普通路径均可）

**发布前的引擎前提**（详见 `docs/SETUP.md` §7-8）：

- 视频号：默认走 ego lite（需 app 运行 + 该平台在 app 内登录过）；**没装 ego 时用 `--spx-mode sau`**（patchright + 扫码 cookie，先跑一次 `bash vendor/social-auto-upload/run_sau.sh login --account default --no-headless`）
- 抖音 / 小红书：目前只支持 ego lite；未登录时 `preflight.sh` 会给 ⚠️，不要把它当成功
- 首次在陌生机器上发布，先跑 `bash pipeline/publish/preflight.sh "$W"`，再发

## 3. 阶段一：analysis（一条命令）

```bash
RUN_STAGE=analysis bash $PIPELINE_ROOT/pipeline/run_cut.sh <视频路径> [输出根目录]
```

自动完成：转录 → 文案匹配（飞书 → 本地文件夹兜底）→ 词级更正 → 分析 → 口癖剔除 → 静音段预计算。
产出 `<工作区>/剪口播/{1_转录,2_分析,3_审核}`，并写 `state.json`。
（整句口误判定的 API 版默认关闭——无人值守替身实测有误删。判定在下一步由 Agent 做。）

批量：`bash $PIPELINE_ROOT/pipeline/cut/run_batch.sh <视频文件夹> [输出根目录]` 逐条跑 analysis，再**逐条**做第 4 节（每条独立判口误 / 断句）。

> 本地文案兜底会搜「视频所在文件夹 + 当前 shell 目录」。文案不在视频旁边时，先 `cd` 到文案目录再跑，
> 或 `LOCAL_SCRIPT_DIR=<文案目录> RUN_STAGE=analysis bash ...`；指定单个文件用 `LOCAL_SCRIPT=<文案文件>`。

## 4. 阶段二：Agent 语义决策（剪辑的灵魂）

先定档，别凭感觉全做或全跳：

```bash
node $PIPELINE_ROOT/pipeline/cut/pick_mode.js "$W"
```

**轻档（默认）**：整句口误判定、断句决策、ASR-only 术语纠错、封面目检、srt 通读
**重档**（删除 > 8 段或 > 8s、有句中重说候选、边界案例 > 3）：追加能量验证 + 双向边界验证 + 逐案听审

**任何档位都不能省**：交付前后审（见 5B.3）。

1. **确认文本源（硬检查，不许跳过）**：`ls "$W/1_转录/feishu_script.json"`
   - **有** → 读 `feishu_match_status.json` 确认 `ok:true`，再看 `feishu_script.json` 的 `source`：
     - `feishu`：飞书表匹配到的记录；`candidateTitles` / `coverTitle` 是表里存的候选标题 / 封面文案，**必须**跑差异清单
     - `local`：本地文件夹兜底找到的文案（`local_path` 指向文件）。**先看 `1_转录/本地文案匹配.json`**，
       确认选中的文件和这条视频是同一篇（标题 / 开头对得上），别拿隔壁那条的稿子当基准。拿不准就复核重找：
       `node $PIPELINE_ROOT/pipeline/cut/match_local_script.js "$W" --file <确认的文案> --force`
   - **无** → ASR-only。先看 `feishu_match_status.json` 的 `reason`（`no_match` / `empty_script` / `lark_missing` / `lark_error` / `local_no_match`）。
     能补就补（飞书 `match_feishu_script.js --force`；本地 `match_local_script.js --force`）。
     补不了就 ASR-only，并在交付汇报里**明说**「本条无文案，重说漏剪风险更高」；
     发审核 / 复检链接时 `notify_review.js` **必须带 `--asr-only`**（页面顶部会显示「文稿：仅语音识别 ⚠️」，别让用户在不知情下审一条降级片）。

2. **文案差异清单（有文案时必做）**：
   ```bash
   node $PIPELINE_ROOT/pipeline/cut/diff_script_asr.js "$W"
   ```
   产出 `2_分析/文案差异.json`：识别稿里「文案中不存在」的每一段，带时间码。**逐条判定**：
   - 重说 / 口误 → 词下标并入 `speech_errors.json` 的 `delete_idx`
   - 语气词、必要增补 → 保留
   这是抓「我跟你讲 → 我跟你说」这类**不完全相同**重说的唯一可靠手段——精确子串匹配抓不到，靠 Agent 通读也实测会漏。

2.5 **先修正识别稿的识别错误（断句之前必做）**：字幕里的错字是 **ASR 认错**，不是创作者写错或说错；文案逐字稿是正字来源。`2_分析/错别字更正.json` 是历史文件名，语义 = 识别错误更正表（词下标 → 正字）。
   - **有文案**：对照逐字稿逐句复核——认错的补 `{"corrections":{"<词下标>":"<正字>"}}`；**整句重说 / 口误碎片**才进 `delete_idx` 删掉（别靠改字盖住）；多出一两个不影响原意的字词酌情保留，少说的不要硬补（都为了音画同步）。
   - **ASR-only**：analysis 已按背景资料 `misreads` 机械纠术语；剩下的同音误识别按语义补进更正表，拿不准的宁可不改。
   - 写完跑 **`node pipeline/cut/merge_corrections.js "$W"`** 合并（**别手改** `1_转录/script_corrections.json`，会写坏 matched / coverage）。
   - **然后**才写 `字幕断句.json`，断句行必须用修好的正字。
   - ⚠️ **两条数据流别混**：`字幕断句.json` 是纯文本、**只定分行**；审核页 / 成片字幕的文字来自 `subtitles_words.json` + `script_corrections.json`。在断句里写对正字不算修正了识别错误——必须走「更正表 → merge_corrections → script_corrections」这条链。`validate_decisions.js` 会逐字比对，一对一单字差异没落地直接 **FAIL**（附词下标和正字）；多说 / 少说只 WARN。
   - **口径**：创作者按文案说，偶尔说错或多说 / 少说一两个字；**文案最准确**，但字幕要**音画同步**。Agent 按语义判断哪些是 ASR 识别错误、哪些是多说 / 少说，把正字写进更正表，再在「字对了、仍跟着实际语音」的文本上分行。主链路是 Agent 语义判断，程序化自动更正只是起点 / 候选，可以覆盖、撤销、补充。

3. **整句口误判定**：对照文案判断"这句实际语音和文案对得上吗"（重复重说 / 残句 / 句内卡顿 / 纯语气词句）→ 词下标并入 `2_分析/speech_errors.json` 的 `delete_idx`（先备份）。**漏判优于过删**

4. **句中重说 + 边界验证**：→ `references/boundary.md`（能量验证、双向边界验证、三个翻车点）。`pick_mode.js` 的候选是**起点不是终点**，它只查完全相同的重复。

5. **断句**：写 `2_分析/字幕断句.json`（规则与坑见 `references/transcribe.md`）。
   有文案就对比文案 + 识别稿全文按语义分行；ASR-only 就直接按识别稿语义断，**不许因为没文案退回机械切分**。
   这版行会随审核包给用户逐行审、可手动合并 / 拆分。行长以语义优先、兼顾画幅（≈ ≤16 字为宜，超了也别硬断）。
   **断句降级要报**：`subtitles_final.json` 的 `lineBreakDegraded=true` = Agent 断句没生效、成片换行是机械切的，打包会 warn，交付汇报必须说明。

6. **偏差碎片判定**：引擎对"说出口但文案没有"的片段不并入字幕；Agent 逐条判保留还是剪。**成片里不允许"有语音无字幕"的实质内容**。

7. **封面**：没有飞书标题时必须写 `2_分析/封面.json`（语义提炼钩子标题 + time + 3 条候选）。标题口径：**第一人称、≤14 字、不用第三人称转述**。`time` 只是选帧锚点（内置智能选帧会按睁眼 / 清晰度重挑），生成后**目检** `3_审核/封面候选.jpg` + 成品（双眼睁开 / 表情自然 / 构图稳 / 无杂物）。细则 → `references/jianying.md`
   - **候选标题优先级**：① 飞书表「封面文案」列（写稿时专为封面定的短句）当主推 ② 「候选标题」列（3 条，第一行 = 主推）作备选 ③ 两列都空 → `封面.json` 的 `candidates` ④ 再没有才按文案 / 字幕现场提炼（**这一层会打显式告警**，现场编的标题质量不稳）。
   - **裁决只有一处**：`cover_titles.py --json-detail` 返回 `{candidates, source, primary}`，打包脚本都用它写 `bundle.coverCandidates` + 封面图上叠的字——**三处同源**，别在打包脚本里另起一套优先级。
   - 飞书候选可能长于 14 字：**保留原样不硬截**，页面会给提示，由用户挑或精简。

8. **决策产物自检（5 个文件写齐后、导出字幕前必跑）**：
   ```bash
   node $PIPELINE_ROOT/pipeline/cut/validate_decisions.js "$W"
   ```
   5 个文件：`错别字更正.json` → `边界审查/decisions.json` / `speech_errors.json` → `字幕断句.json` → `封面.json`。只读校验：合法 JSON、`delete_idx` 整数且不越界 / 不重复且与 decisions 对应、**断句正字是否真的落到词表**（一对一单字差异 → FAIL）、断句行不带引号、封面标题 ≤14 字且 3 条候选齐全。**有 FAIL 就地改并重跑**。**不要手写临时校验脚本**——实测返工大多出在手写校验代码本身。

**决策只落 `2_分析/边界审查/decisions.json`**，禁止直接改 `3_审核/subtitles_final.json` 的 keeps（重跑 final 会全冲掉）。优先级链与 schema → `references/boundary.md`。

## 5A. 路径 A（剪映）

```bash
RUN_STAGE=final bash $PIPELINE_ROOT/pipeline/run_cut.sh <视频路径> [输出根目录]
```

→ 剪映草稿装库 → 人工审改导出 → 用户说「导出了」→ `find_exported_video.sh` → 发布。
**装库 / 损坏修复 / 导出约定 / 封面文字规范全部在 `references/jianying.md`。**

**装草稿前必须核对字幕**：`3_审核/subtitles_final.json` 的 `lineMethod` 若是 `script_char_align`（按文案字符定长切分），实测会把 17 字行切成 16+1 并**吞掉尾字**。判据只有一条：`cues 文本拼接后的字数 == 2_分析/字幕断句.json 的 lines 拼接字数`。不相等就重导：
`KOUBO_SUB_BASIS=review node $PIPELINE_ROOT/transcribe/scripts/export_final_subtitles.js "$W"`，再重建草稿。**别只看条数**——条数相同也可能丢字。

**A 与 B 的成片时长会不一样**：A 在导出后跑 `cut/review_boundaries.py`（边界吸附 + 内部静音二次切），keeps 会变多、成片变短；B 走 `KEEPS_OVERRIDE=1` 跳过这步，保持审核页那一版。交付汇报要主动说明这个差。

## 5B. 路径 B（Concat 全自动）

需先装 `concat-cli`（`bash pipeline/render/setup_concat.sh`，需要 Rust 工具链），`RENDER=concat` 显式启用。

**审核页服务（可选）**：`deploy/` 是一套自托管的手机审核服务（上传原片、逐行审字 / 断句、换 BGM、选封面标题、点出片 / 发布）。不部署也能用——打包产出的审核包在本地打开即可；部署见 `deploy/README.md`。

```bash
# 1) 打包待审（不传视频，只传音频 + 逐字稿）
node $SKILL/pipeline/review/build_review_bundle.js --ws "$W" --title "<片名>" \
     --video "$VIDEO" --upload --register
node $SKILL/pipeline/review/notify_review.js --url "<链接>" --title "<片名>" --duration <原片秒>

# 2) 用户在页面改完 → 回灌出片（唯一出片入口）
node $SKILL/pipeline/review/apply_review.js --job "<jobId>" --ws "$W" --video "$VIDEO"

# 3) 后审通过 → 发成片复检链接（可返工）
node $SKILL/pipeline/review/build_final_bundle.js --ws "$W" --video "<成片>" \
     --title "<片名>" --upload --register
node $SKILL/pipeline/review/notify_review.js --final --url "<复检链接>" --title "<片名>" \
     --duration <成片秒> --round <第几版>
```

### 5B.1 退出码

`0` 可交付 · `2` 前置校验不通过（别 `--force` 硬跑）· `3` + `4_发布包/` **有成片 = 成片与定稿不一致，禁止交付**（读 `3_审核/成片一致性审查.json` 定位后 `--force` 重跑）；**没成片 = 渲染失败**。

有成片、但失败项只有最后一段包络相关低 → 先怀疑审查器误伤（末段包络被成片音频末尾截断），**别急着重渲**：确认时长正常后加 `--reuse-render` 复用已有成片重跑审查与归档。判据见 `references/concat.md` §3.2。

### 5B.2 不要手跑 final / finalize

`finalize_concat.py` 内部没有任何一致性校验，手跑它等于跳过最后一道防线。渲染唯一入口是 `apply_review.js`。

### 5B.3 后审（必做）

- `3_审核/删除合理性审查.json` 的 `suspicious`：**有停顿 = 真重说（删对了）；无缝黏连 = 误删**。判错改 `finalSelected` 后 `--force`
- `3_审核/成片一致性审查.json`：时长 / 逐段包络 / 人声扫描三项都要过；还要看 `lineBreaksMatch`——`false` 表示成片字幕分行和用户审过的对不上，查 `3_审核/页面断句定版.json` 与 `subtitles_final.json` 的 `wordIdxs`
- 出片时已自动做**整片音频处理**（EQ + 响度归一化到 -15 LUFS + 真峰 ≤ -1.0 dBTP，视频流 copy 不重编码画面）；复检页听到的就是处理后的效果，别再单独跑一遍响度处理

### 5B.4 复检页与返工

成片音频（96k 单声道）发出去听真成片，还能继续改 →「再改一版」出新一版；「这版可以了」只置 approved 不渲染。每轮新 job（`-f1/-f2`），**永远发最新一版**，重跑过必须重建重发。细节 → `references/concat.md`。

### 5B.5 配乐（BGM）

曲库在 `bgm/library.json`，仓库**不带音频文件**（版权原因），首次使用先跑一次下载入库：

```bash
python3 $SKILL/pipeline/bgm/build_library.py            # 按 bgm/sources.json 下载 + 归一到 -18 LUFS
python3 $SKILL/pipeline/bgm/build_library.py --check    # 只为体检
node $SKILL/pipeline/review/build_review_bundle.js ... --bgm <id>   # 打包时指定某首
```

- 每条片子**打包时随机挑一首**（避开最近 3 条用过的），用户可在审核页 / 复检页换
- 落点：只存 id 到 `review_state.bgm`；出片时按 id 找 `bgm/library/<id>.mp3`，以 `BGM_FILE` / `BGM_VOL` 传给 `run_cut.sh`
- 响度：成片里 BGM 音量**自动 duck**（按实测 LUFS 反推），入库归一至 -18 LUFS 是前提，加新曲必须走 `build_library.py`
- 淡化：循环接缝 0.35s 淡出淡入、片尾 1.8s 淡出、开头 0.5s 淡入（内置，勿手改）
- 曲库为空 / 文件缺失 → 跳过 BGM（等价 `--no-bgm`），不会搞挂整条片

## 6. 交付前 QC（一条命令）

```bash
$PIPELINE_ROOT/.venv/bin/python $PIPELINE_ROOT/pipeline/qc.py "$W"
```

输出 14 项 PASS / WARN / FAIL + `3_审核/QC报告.md`（含"剪掉了什么"对照表）。**有 FAIL 不交付。**
它只汇总现有报告（对齐率、两份审查报告、keeps 连续性、开头静音、封面、成片、**字幕入点校准**），不重算算法。
第 1 项：`alignCoverage` 须 100%（每个文案字都进了字幕）、`alignDroppedChars` 须 0（没有整段漏进字幕）。
**11-14 项 = 成片本身体检**：整片响度（目标 -15 LUFS）/ 真峰值（≤ -1.0 dBTP）/ 帧率（标准帧率）/ 分辨率与码率。

> 升级 Concat 引擎后先跑冒烟（10 秒判定还能不能出片）：
> `$PIPELINE_ROOT/.venv/bin/python $PIPELINE_ROOT/pipeline/tools/smoke_concat.py`

## 7. 发布

```bash
bash $SKILL/pipeline/publish/preflight.sh "$W"          # 6 项预检，不过就停
bash $SKILL/pipeline/publish/run_publish_all.sh "$W" --video "<成片>"
```

平台标题由 Agent 写进 `平台标题.json`（小红书 ≤20 / 视频号 ≤16 字），脚本不硬切。
成功判据必须是平台侧可观测状态，**不许把"没报错"当成功**。细节 → `references/publish.md`。

**多账号**：一个账号对应一个浏览器 Profile，账号表在 `pipeline/publish/accounts.json`（模板 `accounts.example.json`）。发布前先确认这条片子发哪个号（用户没明确说就问一句），命令带 `--account <账号名>`：

```bash
bash $SKILL/pipeline/publish/run_publish_all.sh "$W" --video "<成片>" --account <账号名>
bash $SKILL/pipeline/publish/run_publish.sh --list-accounts   # 看现有账号与所属 Profile
```

- 不传 `--account` 时走单账号自动探测流程，行为不变
- 指定账号在某平台没配置 → 跳过该平台并报错，**不会落到别的账号**
- 新账号先在对应 Profile 里登录一次，再把 Profile 写进 `accounts.json`

**上传完成判据（视频号）**：预览卡「取消上传」在 = 还在传，它消失并变「删除」= 传完。脚本已按此判定，**不要按文件体积估时间**。

## 8. 交付汇报（每次结束）

报清：① 路径与工作区 ② 文案来源（飞书 / **本地文件路径** / ASR-only）③ **剪掉了什么**（`qc.py` 的对照表，验收重点）④ 断句是否生效（"断句决策来源: 执行 Agent" 还是回退）+ 分行来源（`lineBreakSource`）与 `lineBreaksMatch` ⑤ 渲染状态（A：草稿名 + 导出指引；B：4K 成片 + 复检链接）⑥ 发布 / 预填状态与待接管项 ⑦ **配乐是哪首** ⑧ **封面候选来源**（`feishu` / `agent` / `script`；出现后两者要说明标题是现场编的）。

## 9. 红线（不可协商）

1. 不许交付 exit 3 的成片
2. 不许跳过 `suspicious` 复核
3. 不许手改 `subtitles_final.json` 的 keeps（只写 `decisions.json`）
4. 不许手跑 `finalize_concat.py` 取代 `apply_review`
5. 不许发不带版本短码（`finalSha`）的复检链接；重跑过必须重发
6. 不许把"没报错"当发布成功
7. 字幕文本必须与文案逐字一致（`alignCoverage`=100% 且 `alignDroppedChars`=0）。**不许把「让用户去剪映手改几条字幕」当交付**——文案字对不上就是脚本 bug
8. 不编造个人经历 / 数据；不替代创作者写事实性内容

## 附录：references 指针

| 主题 | 文件 |
|---|---|
| 转录、双模式、纠错、断句、数字对齐坑 | `references/transcribe.md` |
| 句中重说、能量验证、decisions.json、调参红线 | `references/boundary.md` |
| 剪映路径（装库 / 损坏 / 导出 / 封面） | `references/jianying.md` |
| Concat 路径（审核环 / 后审 / 复检 / 服务） | `references/concat.md` |
| 三平台发布细节 | `references/publish.md` |
| 审核服务部署 | `deploy/README.md` |
