# 发布（三平台）

> 从 SKILL.md 拆出（2026-11-02）。

## 入口

```bash
bash "$SKILL/pipeline/publish/preflight.sh" "$W"           # 先预检
bash "$SKILL/pipeline/publish/run_publish_all.sh" "$W" --video "<成片>"
```

- `--platform all|视频号|抖音|小红书`，默认 all
- `--account <账号名>`：发到 `accounts.json` 里指定账号；`run_publish_all.sh` / `glue_publish.py` / `prefill_batch.sh` 同支持；glue/all 层可用环境变量 `EGO_ACCOUNT` 等价传账号（`run_publish.sh` 直跑不认环境变量，必须显式 `--account`）
- 推荐显式 `--video`：发布包里有多个/旧视频时会挑错（不传则取 `_4K.mp4` 或最大的视频）
- 批量：`prefill_batch.sh --manifest <清单>`（行格式 `工作区|成片`，可选第三列 `账号`；`--scan` 生成；每条强制独立 space，跑完输出接管对照表）

## 各平台形态（2026-10-29 起统一走 ego-browser，同步 Chrome 登录态）

| 平台 | 动作 | 成功判据 |
|---|---|---|
| 抖音 | 预填（上传 + 标题/正文/标签 + 设封面，**不点暂存**，页面留待接管） | 文件卡片「重新上传」+ 表单填好 |
| 小红书 | 存草稿 | 草稿箱计数递增 |
| 视频号 | 存草稿 | iframe 内点「保存草稿」成功且按钮非禁用；短标题填「短标题:」字段 |

`--spx-mode sau` / `--xhs-mode sau` 可回退到内嵌 sau 引擎（需 `sau_video_upload.py check --account mom`，无效就 `login --no-headless` 弹浏览器，阻塞等扫码，**不要甩 bash 命令让用户自己敲**）。

**铁律**：prefill **不回写**飞书「是否发布」；成功判据必须是平台侧可观测状态变化，禁止把「没报错」当成功，也**不许再把「草稿箱」这三个字当成功文案**（那是侧边栏文本，2026-11-02 实测过：页面实际报「保存草稿失败」，日志却打了 ✅。必须匹配「已保存」并显式排除「保存草稿失败」）。

## 平台标题：Agent 写，脚本不硬切

脚本按标点切分的兜底会产出"是打开了我的慧眼"这种从中间截出来的残句。

1. Agent 读飞书「选题标题」+ 正文语义，为**小红书（≤20 字）**和**视频号（≤16 字）**各写一个通顺、完整、有钩子的短标题（保留金句/反转；两个平台要有区分度）
2. 写进 `$W/4_发布包/平台标题.json`：`{"小红书": "<标题>", "视频号": "<短标题>"}`
3. 再跑 `publish_to_feishu.js` 生成 `发布文案.md`（脚本优先读这个 json）
4. 超长会 warn 并退兜底 → 改短重写

写作要点：完整判断句或完整钩子（如「孤独不是诅咒」），不要从长标题中间抠半句（如「是打开了我的慧眼」）。视频号短标题**不能带标点**（逗号会被去掉）。

## 发布文案规范（2026-10-28 定版）

- ❌ **不要加免责声明**：正文里不要出现「（非专业建议，仅供参考）」「（个人观点，不代表任何机构立场）」——用户明确不要
- ✅ 标签逐个确认**必须等联想弹窗**（2026-10-31 实测）：光标移到标签末尾 → **等 1.5s 让话题联想下拉弹出来** → 再按空格确认。旧值 200ms 会导致标签退化成纯文本。等待时间由 `TAG_POPUP_WAIT_MS` 控制（默认 1500ms，慢网可设 2000）
- ✅ 「标签」列支持三平台分套（2026-11-24）：单元格写三行，`抖音：#a #b #c #d #e` / `小红书：…` / `视频号：…`，`publish_to_feishu.js` 按平台各取一套；没有平台前缀的老记录退回三平台共用一串。抖音/小红书仍受 `MAX_TAGS=5` 截断，所以每行最多写 5 个

## 视频号上传完成的真判据（2026-11-04 定版，直接看按钮）

**「取消上传」按钮在 = 还在传；按钮消失（变成「删除」）= 传完了。** 这是唯一可靠的信号（用户实拍确认），其余全是噪声：

| 页面状态 | 预览卡按钮 | 百分比 | 说明 |
|---|---|---|---|
| 刚选文件 | 取消上传 | 0%→NN% | 正在上传 |
| 上传完成 | **删除** | 消失 | 缩略图可播、封面预览生成 |
| 秒传（同一文件传过） | 直接是**删除** | 无 | 选完即成品态，别等进度条 |

**存草稿的回执文案是「已保存」**（2026-11-04 实测）：点击后约 1.5s 出现，只有两个字。
旧正则只认「保存成功/草稿已保存/已保存到草稿箱/草稿保存成功」→ 全部命不中 →
**存成功也报失败，还重试 12 次**（21:31 那轮真存了 12 次，草稿箱里只留一条，平台按覆盖处理）。

探针在 `publish_platform.js`（`WX_UPLOAD_PROBE` / `probeWxUpload`），两个阶段共用：

1. **Phase A** 等上传真正开始（见到「取消上传」/百分比，实测选完文件 1~2s 就有）——只在硬等才有「假静默」
2. **Phase B** 等它消失：出现「删除」→ 立刻判完成；仅「取消上传」消失 → 连确认 2 次（间隔 0.6s）

配套删掉的东西（都是「上传完了还在干等」的元凶）：

- 上传阶段旧判据 `非blob video / finder 封面图 / 上传完成文案`——视频号三样全不命中，645MB 明明 90s 传完还空等满 90s
- 保存前闸门旧逻辑「按体积至少等 N 秒」（645MB → 107s）——**已删**。上传阶段已确认完成（`uploadState.ok`）时只复核 1 次就放行

⚠️ **旧探针读不到这个按钮的真正原因**：wujie 把发布页 iframe 藏在 **shadow root** 里，
`__allDocs()` 只扫 `document.querySelectorAll('iframe')` → 卡片里的文字根本没进过视野
（所以旧日志里一次「上传中」都没打过）。新探针自己下钻 shadow root + 嵌套 iframe（最多 6 层）。
读不到时会打印「🔬 DOM 族谱」，直接指认每一层 document/shadow 的规模与命中词。

⚠️ **别顺手点它**：`closeWeixinModals` 的关闭词表里有「取消」，而「取消上传」也含「取消」——
已在代码里显式排除，否则会把正在传的视频中断掉，最后存出一条没有视频的空草稿。


## 小红书上传完成的真判据（2026-10-31 实测 + 提速）

小红书上传统计是页面文本「…_4K.mov **上传中 NN%**」+ `.uploading` 元素；524MB/4K 实测 **44s 传完**，传完这两个同时消失，右上角变「**重新上传**」、卡片出现「**检测为高清视频…**」。

`<video>` 全程是 blob、页面永远没有「上传完成」文案，所以旧版只能死等 60 秒。现在 `verifyUploadLanded` 判据优先级：

```
非 blob <video> > 「上传完成」文案 > 「重新上传」卡片 > 上传进度消失（连续 2 次探测） > 表单出现（弱信号）
```

配合「填表与上传并行」：上传后只探 6s（soft）就去填标题/正文/标签，保存草稿前再校验——实测保存前那段从 60s 降到 **9s**。

## 小红书「原创声明」与「更多设置」的正确点法（2026-10-31 按真机 DOM 修）

1. ego 的 `page` 对象**没有 `$` 方法**（旧代码 `page.$('text=原创声明')` 直接抛错，导致原创声明从来没勾上）→ 一律用 `evalInFrames` 查元素 + `click()`
2. 开关是行内 `.custom-switch-wrapper`（内含 input）；点开后弹窗**要 ~2.5s 才渲染**（旧值 1.2s 必然找不到确认按钮），现在轮询最多 6s
3. 弹窗里「我已阅读并同意」是自定义控件（不是 `input[type=checkbox]`）→ 按 class/role 含 checkbox 再按文本兜底点，最后点「声明原创」并校验弹窗消失
4. 「更多设置」不是标准 `role=button`（旧选择器 matched 0，每次白等 5s）→ 改 `evalInFrames` 按文本找，找不到就秒过

## ego lite 卡死

运行久了/space 堆积会把 `ego-browser` CLI 卡住（日志停在「引擎: ego-browser」很久、无任何输出）。

- 让用户重启 ego lite 再重跑
- 重跑前 `pkill -f glue_publish.py` 清残留
- 用 `PYTHONUNBUFFERED=1 ... > /tmp/pub.log 2>&1` 落盘，**别用 `| tail`**（tail 会缓冲，卡住时一点进度都看不到）
- 实时日志其实在 `/tmp/koubo-publish-run.log`（`run_publish.sh` 结束才 cat 到 stdout），监控要 tail 这个文件

## 平台细节

见 `pipeline/publish/publish_platform.js` 头注释（抖音双隐藏 file input、封面必须设等）与 `pipeline/publish/run_publish.sh`。

## 多账号（2026-12-04 起）

同一平台发到不同账号，靠 **ego 的多 Profile 隔离**：一个账号 = 一个 Chrome Profile，账号之间互不踢登录态。

```bash
bash pipeline/publish/run_publish.sh <工作区> --video <成片> --account 主号 --platform 抖音
bash pipeline/publish/run_publish_all.sh <工作区> --video <成片> --account 小号
bash pipeline/publish/run_publish.sh --list-accounts          # 看现有账号表
```

- 账号表：`pipeline/publish/accounts.json`
  ```json
  {"accounts": {"主号": {"抖音": "Profile 2", "小红书": "Profile 1", "视频号": "Profile 2"},
                "小号": {"抖音": "Default"}}}
  ```
- `--account` 已贯通四个入口：`run_publish.sh`（直跑）、`run_publish_all.sh`（全链路）、`glue_publish.py`（胶水层）、`prefill_batch.sh`（批量；清单第三列按条覆盖）。
- 传了 `--account` 时**不再走自动探测**（人工映射优先），日志会打「↪ 指定账号：… profile=…」；该账号在某平台没配置 → 跳过该平台并报错，绝不落到别的账号。
- 不传 `--account`：维持原单账号流程（自动探测 profile），行为不变。
- 查 profile 名：`ego-browser nodejs -e 'console.log(JSON.stringify(await profiles()))'`
- 加一个新账号：在目标 Profile 里登录一次（`taskSpace(name,{profileId})` 建空间 → `page.goto` 登录页 → `task.handOff()` 让用户扫码），登录后把该 Profile 写进 accounts.json。
