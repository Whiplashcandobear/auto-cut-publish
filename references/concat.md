# 路径 B · Concat 全自动（审核环 + 复检 + 后审）

> 从 SKILL.md 拆出（2026-11-02）。这是全自动路线：Agent + 审核页驱动，人只在手机上看两次。

## 为什么不用剪映做全自动

剪映**不能命令行导出**（分辨率取决于剪映版本 / 会员，导出还得人工点面板），也**无法自动处理音频（EQ/响度归一化）/BGM/后审**。Concat 路径能全自动跑到底并直出 4K/10bit，所以"无人值守 + 直接接发布"只能走它。

## 链路总览

```
手机上传原片 → analysis + 语义决策 → 打包审核包（不上传视频）
  → 群里发链接 → 用户手机改 → 点「改好了，出片」或群里说
  → apply_review 出 4K（自动：误删救回 + 吞词护栏 + 偏差门禁）
  → Agent 后审（读两份报告）
  → build_final_bundle 发【成片复检链接】（可继续改，可循环）
  → 群里说「发布」→ preflight → 三平台
```

## 1. 打包审核包

```bash
node "$SKILL/pipeline/review/build_review_bundle.js" --ws "$W" --title "<片名>" \
     --video "$VIDEO" --upload --register
```

输出 `🔗` 那行 = 审核链接（带 job_token，只在群里发）。审核包只传音频 + 逐字稿，**不传视频**；抽帧在本地做。

审核包内容：`audio.mp3`（源片音频）+ `words.json` + `silence_periods.json` + `peaks.json` + `subtitles_final.json` + `bundle.json` + `review_state.json` + `frames/cover.jpg`。

### 分行断句随包下发（2026-11-11）

以前 `bundle.initial.subtitleCues` 虽然一直有，但页面**从不消费**——用户只看到逐字稿，成片字幕怎么换行要点了「出片」才知道。现在：

- `build_review_bundle.js` 核对 `subtitles_final.json` 的 `subBasis === 'review'` 且每条 cue 带 `wordIdxs`，不符合就按 `KOUBO_SUB_BASIS=review` 重导一次（**唯一裁决点**）。
- `bundle.initial` 新增 `subtitleLineBreaks`（每行＝一组 words.json 原词下标）、`subtitleInfo`（行数／断点来源／最长行）；`review_state.lineBreaks` 存同一份初值。
- 审核页新增「成片字幕 · 分行」区：按行展示、播放同步高亮、点字断行／并入上一行，改动写回 `state.lineBreaks`；复检页同样展示并继承上一轮定版。
- 出片时 `apply_review.js` 把 `state.lineBreaks` 写成 `3_审核/页面断句定版.json`，`export_final_subtitles.js` 优先按它分行（`lineBreakSource=page`），一致性审查逐行比对。
- **断点绑定词下标**：用户删句改字后行内容实时变、断点不用重算；整行被剪掉时出片自动跳过。
- **老包兼容**：没有 `wordIdxs` 的旧审核包，页面不显示分行区（不拿成片时间轴瞎猜换行），出片退回 Agent 语义断句。想让已发链接生效 → 原地补包（见 `deploy/README.md`），不必重跑转录。

## 2. apply_review：唯一的出片入口

```bash
node "$SKILL/pipeline/review/apply_review.js" --job "<jobId>" --ws "$W" --video "$VIDEO"
```

⚠️ **不要手跑 `RUN_STAGE=final`，也不要手跑 `finalize_concat.py`**——这两条都会绕过一致性门禁，等于交付一条没人校验过的片子。`finalize_concat.py` 内部没有任何校验（`grep verify → 0`）。

### 出片时自动发生的四件事（finalize_concat.py，2026-11-09）

出片入口现在同时负责「导 4K → 锁帧率 → 10bit → 整片音频处理 → 记引擎版本」，
不要在这些地方另起脚本：

| 步骤 | 做什么 | 为什么 |
|---|---|---|
| 版本门禁 | `version` 的 `apiVersion` ≠ `0.2` → 直接停 | 契约变了（方法形状/字段语义）本脚本会读错字段，不硬跑 |
| 锁帧率 | 从项目时间线读 `rateNum/rateDen` 显式传给 `export.run` | 源片常是 VFR（`359/12`≈29.92），不锁就会原样传给平台重采样 |
| 10bit | `tenBit: true`（`--no-ten-bit` 可关） | 4K 肤色渐变/暗部 8bit 出色带，体积只大 10~15% |
| 整片音频 | `audio_post.py`：EQ + loudnorm(-15 LUFS) + 真峰 | 响度不能在 clip 上做（见下），必须在混音之后整片做 |

出片后成片**必然**被重写一次音频（视频流 copy，画面零损失）；手机复检页
抽出来的 `final.mp3` 就是处理后的效果。

### 音频链：为什么 clip 上不挂 `concat.loudness`

**旧链**（每个视频 clip 各挂一遍）：

```
concat.denoise(85) + concat.enhance-voice(60) + concat.loudness(-16)
```

**新链**（2026-11-09 改造，实测依据见 `docs/Concat升级与B路线审查_2026-11-09.md`）：

```
concat.enhance-voice(65) + 人声统一增益（整片量一次 LUFS，所有 clip 同一系数）
```

| 改动 | 实测问题 |
|---|---|
| 去掉逐段 `concat.loudness` | 70 段 = 70 次独立动态归一化：段间电平跳变、整片只到 **-17.18 LUFS**（目标 -16）、LRA 压到 3.8 LU（口播的起伏没了） |
| 去掉独立的 `concat.denoise`（默认 0） | `enhance-voice` 自带一次 afftdn，两条串联 = 双重谱减（nr 31.5+16.8dB）→ 水声/金属尾音。环境噪声大时用 `--denoise 50~60` 单独加回 |
| 人声电平改**统一增益** | 整片量一次 LUFS → 增益系数给所有 clip，段间一致；BGM duck 仍以 `--loudness`（人声目标 -15）为参照 |

**整片音频处理**（`pipeline/render/audio_post.py`，出片后自动跑，视频流 copy）：

```
highpass 70Hz → equalizer 250Hz -2dB → equalizer 3200Hz +2dB
→ loudnorm I=-15 TP=-2.5 LRA=11（两遍法，带 measured_* 参数）
```

- 目标：**-15 LUFS**（平台甜区 -16 ~ -14），真峰 **≤ -1.0 dBTP**；
- **不接 alimiter**：ffmpeg 的 alimiter 默认 auto-level，会把信号往上抬
  （实测真峰从 -1.29 抬到 -1.03，更糟），关掉 auto-level 又会啃掉 ~1.5dB 平均响度；
- loudnorm 的 TP 目标取 **-2.5**：实测 TP=-1.5 → 真峰 -1.29；TP=-2.0 → 真峰 -1.04（非单调）；
  TP=-2.5 → 真峰 -2.20，稳；
- 处理后会自动复测：响度偏离目标 >1.5dB 或真峰超标 → **不替换原片**，报错；
- 调试用 `--no-audio-post` 跳过（正常交付别开）。

### 帧率与位深

- **源帧率先量化**（`quantize_rate`）：29.92 → 30/1、23.98 → 24/1、59.94 → 60/1。
  时间轴按整帧对齐，导出是恒定帧率，平台不用猜。keep 的帧对齐用量化后的帧率；
- **10bit 默认开**（`--no-ten-bit` 关）。

### 升级后先跑冒烟

```bash
$PIPELINE_ROOT/.venv/bin/python $PIPELINE_ROOT/pipeline/tools/smoke_concat.py
```

4 秒素材跑真实脚本（建时间线 → 出片 → 音频处理），10 项断言：分辨率 / 帧率 /
位深 / 时长 / 音轨 / 整片响度 / 真峰 / 字幕是否真的画在画面上。全程 ~6 秒，
任何一项不对 → 退出码 1。**升级引擎后先跑它，再出真片。**

### 引擎版本要落盘

`finalize_concat.py` 每次出片会把 `concat` 版本与 `apiVersion` 写进
`3_审核/渲染引擎版本.json` 和 `state.json`（`engine.concat` / `engine.apiVersion`）。
出问题时先看这两个字段，别靠猜。


### 退出码（2026-11-02 修正语义，勿再写成"3=执行失败"）

| 码 | 含义 | 怎么做 |
|---|---|---|
| `0` | 成功，4K 成片在 `4_发布包/` | 进后审 |
| `2` | 前置校验不通过（没审完/无改动/超时/状态非法） | 把原因原样告诉用户，**不要 `--force` 硬跑** |
| `3` + `4_发布包/` **有成片** | **成片与手机端定稿不一致，禁止交付** | 读 `3_审核/成片一致性审查.json` 定位漂移 → 修 → `--force` 重跑 |
| `3` + `4_发布包/` **没有成片** | 渲染/导出失败 | 看 `3_审核/review_render.log` 修后重跑 |

区分办法很简单：**exit 3 且 4_发布包 里有成片 = 一致性不通过**。

### 内部的 5 层防线（提交 e2c743b，2026-11-01）

| 层 | 机制 | 谁生效 |
|---|---|---|
| 1 | 吞词护栏：`edgeOverride` 拉界不得吞保留词，重叠 >0.05s 的删除部分剜出 | 自动（实测救回「白」等 7 词） |
| 2 | 渲染端同参 + 吞词校验（此前 1.5/1.8 在渲染端从未生效 = 漂移根源） | 自动 |
| 3 | 删除合理性审查 `audit_deletions.js`：句中断删 + 细图语音无缝跨切点 + 非重说 → 自动救回；切点有停顿 → 记 `suspicious` 交 **Agent** | 自动 + Agent |
| 4 | 工程偏差门禁：项目已存在一律移走重建；时间轴 vs 定稿 keeps 偏差 >0.5s 中止回灌 | 自动硬门禁 |
| 5 | 交付前一致性审查 `verify_render_output.py`：时长 ±0.35s + 逐 keep 能量包络 ±0.6s 对齐 + 全片人声扫描；不一致 exit 3 | **Agent 修复** |

## 3. Agent 后审（必做，不做等于把质量交给脚本）

### 3.1 误删复核：读 `3_审核/删除合理性审查.json`

- `rescues`：脚本已自动救回的（无缝黏连 + 非重说），如实汇报即可
- `suspicious`：**句中断删 + 切点处有停顿** 的存疑删除，必须逐条判断：
  - **有停顿 = 真重说的重启间隙 → 用户删对了**
  - **无缝黏连 = 误删**
  - 判错就改 `review_state` 的 `finalSelected` 后 `apply_review --force` 重跑
  - 拿不准就隔离转写听一下

### 3.2 一致性门禁：读 `3_审核/成片一致性审查.json`

三项：时长偏差、逐 keep 包络相关（低于 `CORR_FAIL=0.35` 的段）、10s 窗无人声。

据此定位是「工程复用污染」「keep 错位」还是「片段丢失」。**不定位就 `--force`，大概率第二次还是 exit 3。**

**先排除误伤，再动成片**（2026-11-11 教训）：失败项如果只是**最后一段**、且相关度明显低于其它段（其它段都 ≥0.7），多半是审查器自己的边界问题——成片音频流比名义时长短一点（AAC 尾包），末段包络被截断。查法：`ffprobe` 量的时长正常、报告里该段 `overlap < 1`，或直接算同位相关（应 ≥0.8）。这类情况**不要重渲**，用 `apply_review --reuse-render` 复用已有成片重跑审查与归档即可（渲染本身没问题，重渲一个字节都不会变）。

## 4. 成片复检（2026-11-02 新增，可返工）

出片成功后**自动**（watcher 或 Agent）跑：

```bash
node "$SKILL/pipeline/review/build_final_bundle.js" --ws "$W" \
     --video "<成片绝对路径>" --title "<片名>" --upload --register
node "$SKILL/pipeline/review/notify_review.js" --final --url "<复检链接>" \
     --title "<片名>" --duration <成片秒> --round <第几版>
```

- 链接让用户听**成片真实音频** + 看字幕，**并且还能改**（改完点「再改一版」→ 又回到 apply_review）
- 每轮一个新 job（`<原jobId>-f1`、`-f2`…），旧轮标 `superseded`，**永远发最新一版**
- 成片被 `--force` 重跑过必须**重建 + 重发**，不能复用旧链接（bundle 里 `finalSha` 前 8 位和群消息里的版本短码对得上才是一版）
- 群里说清：第几版、成片时长、剪掉/保留了什么。**不要说「去剪映验收」**

### 技术要点（改这块前必读）

- `final.mp3` = 从 4K 成片抽的 96k 单声道（253s ≈ 3MB），不传视频
- `bundle.duration` 保持**源片**时长，成片时长放 `finalDuration`——页面在源片坐标算 keeps
- 波形/静音沿用源片那份：复检态复用页面的 `mixMode`（UI 源片坐标、音频成片坐标，`mixToSrc`/`srcToMix` 互转）。换成成片 peaks 反而与 UI 错位
- 双音源：**成片**（含 BGM，听整体效果）/ **干声**（客户端用 keeps 拼接源片，听得清字头字尾）——精修边界必须切干声，BGM 会糊掉 0.02-0.05s 的细节
- 继承：`build_final_bundle` 从 `3_审核/review_state.json`（apply_review 归档）读上一轮定稿，**第 2 轮不能冲掉第 1 轮**

## 5. 审核页的两种态

| | 初剪审核 | 成片复检 |
|---|---|---|
| bundle.mode | 无（默认） | `final` |
| 音频 | 源片 `audio.mp3` | 成片 `final.mp3`（可切干声） |
| 字幕分行 | 打包时按定版文本基准生成，可审可改 | 展示成片真实分行，继承上一轮定版后仍可改 |
| 主按钮 | 「改好了，出片」 | 「再改一版」+「发布」 |
| 提交 | `render_request.json` → watcher | 「再改一版」同上；「发布」→ `publish_request.json` → watcher |

**「发布」（2026-11-09）**：与「群里说一声发布」等价，不是另一套发布逻辑。

```
POST /r/:jobId/api/publish  → publish_request.json
watcher 轮询 /api/publish-pending 领活
  → preflight.sh 预检（2s，确定性；exit 1 立刻拦下，❌ 明细回传页面）
  → 唤醒 Agent 写 平台标题.json → run_publish_all.sh（三平台）
  → Agent 收尾 POST /api/publish-state（doneAt/failed + 各平台状态）
页面每 8s GET /api/publish 轮询：排队中 / 预检中 / 上传中 / 已发布 ✓ / 重新发布
```

几点不能改坏：

- **发布动作只能在 Mac 上跑**（ego-browser + 平台登录态 + 600MB 上传），服务器只做请求与状态中转
- **预检必须先跑**：缺封面、标题超长、成片是上一版、ego 没登录这些，在传 600MB 之前就该拦住
- **failed 优先于 doneAt**：预检挂了但请求上有 doneAt 时不许显示「已发布」
- **超时看门狗 25 分钟**（`KOUBO_PUBLISH_TIMEOUT_MIN`）：Agent 卡在登录态时页面不会一直转
- 已作废的 bundle（`superseded`）服务端直接 409，页面按钮也是灰的——别让旧标签页发错片子
- 演练：`KOUBO_PUBLISH_FAKE=1` 只跑预检 + 回状态，不真发（本地端到端测试用）

**「这版可以了」已下线**：它只写 `approve_request.json`，全仓没有消费者，是个死按钮。点「发布」时会顺带写一条 approve 记录（note=`page-publish`），审计链不断。

## 6. watcher 两段式（页面按钮这条路）

`review_watcher.js` 轮询 `/api/pending` 领活：

```
apply_review 跑完
  ├─ 有 suspicious → 唤醒 Agent（hermes -z）先听审修正，修完再发复检链接
  └─ 干净 → 脚本直接 build_final_bundle + notify --final（快、省 token）
```

出片前会检查 `删除合理性审查.json` 的 `suspicious` 数——**这是补上"页面按钮路径 Agent 不在环"的缺口**。

## 7. 审核服务

- 域名 `127.0.0.1:8793`（Lighthouse，反代 `127.0.0.1:8791`）
- 代码在同仓 `deploy/`（2026-11-02 从 vault 迁入），部署 `cd deploy && ./ship.sh`
- 只托管 + 读写状态，**不在服务器上抽帧/转码/渲染**
- 算法单源：`compute_keeps.js` 不进版本控制，`ship.sh` 每次从 `transcribe/scripts/lib/` 物化后上传
- 版本握手：`GET /api/version`；bundle schema 不一致时 `POST /api/jobs` 返回 409

## 8. 配乐（BGM，2026-11-09）

### 数据流

```
bgm/sources.json（人工登记想收的曲子）
  → pipeline/bgm/build_library.py：下载 → 剪头静音 → 归一 -18 LUFS → 44.1k/128k
  → bgm/library/<id>.mp3（整轨，出片用）+ bgm/preview/<id>.mp3（45s 试听）+ bgm/library.json（清单）
打包 build_review_bundle：随机挑一首（避开最近 3 条）→ bundle.bgm.selected + review_state.bgm
页面：GET /bgm/index.json 渲染列表；试听 GET /bgm/<id>.mp3（Range）；选择写 review_state.bgm
出片 apply_review：resolveChoice(state.bgm) → BGM_FILE + BGM_VOL 环境变量 → run_cut.sh → build_concat_timeline
复检 build_final_bundle：从归档 review_state.bgmUsed 继承，用户在第 2 轮还能换
```

### 为什么必须归一响度

成片里 BGM 音量默认**自动 duck**：build_concat_timeline 现场量 BGM 的 LUFS，反推音量，
让 BGM 落在**人声目标响度下 14dB**（人声链目标 -16 → BGM ≈ -30 LUFS，约为人声的 1/5）。
曲库入库统一归到 **-18 LUFS** 是这个算法的前提——不归一的话每首歌的"下 14dB"听感完全不同。
想回老的固定系数：`BGM_VOL=0.158` 环境变量（run_cut.sh 透传成 `--bgm-volume`）。
新增曲子**必须走 `build_library.py`**，直接扔 mp3 进 library/ 会破坏这个前提。

### 淡化与接缝（2026-11-09 审查采纳）

- **循环接缝**：BGM 比成片短时循环 addClip，每段尾部 0.35s 淡出 + 下一段头部 0.35s 淡入
  （Concat 0.2.9+ 的 clip fadeIn/fadeOut，单位秒）——硬接在波形不连续处会有可听爆音
- **片尾**：最后一段 fadeOut 1.8s（受片段长度钳制），不再硬裁
- **开头**：首段 fadeIn 0.5s
- 参数在 build_concat_timeline：`--bgm-fade-in / --bgm-fade-loop / --bgm-fade-out / --bgm-duck-db`

### 页面交互约定

- 主界面只露「当前曲名 + 风格 + 时长」，点开才是列表——用户要的是"这条片子配的哪首"一眼可见
- 「随机」按钮 = 立刻随机换一条**具体的**曲子并保存；不提供"出片时再随机"的选项（她得知道结果）
- 曲库没同步到服务器时整条隐藏 + 点开提示，不显示空面板
- `state.bgm` 校验：只接受 `[a-z0-9-]{1,32}`；老客户端不带字段时保留原值，不会被一次保存清空

### 许可

Mixkit Stock Music Free License：商用/非商用均可、**无需署名**；不可把音轨单独再分发/转售。
每条曲子的原始链接留在 `bgm/library.json` 的 `source` 字段，出问题可溯源。
