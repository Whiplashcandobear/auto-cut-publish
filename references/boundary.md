# 边界规则（切点/重说/删除段）

> 从 SKILL.md 拆出（2026-11-02）。这一份是剪辑质量的命门，遇到"切早了/切晚了/重复词/残留音"全部看这里。

## 1. B4 句中重说（优先级最高）

同一内容说了两遍，第一遍说错/卡顿 → **删第一遍的词，保留第二遍，字幕挂到第二遍**。

### 1.0 找候选：两条路都要走（2026-11-03 补）

**路一 · 文案差异清单**（有文案时最可靠）

```bash
node $SKILL/pipeline/cut/diff_script_asr.js "$W"    # 产 2_分析/文案差异.json
```

列出识别稿里「文案中不存在」的每一段。重说几乎必然落在这里，因为文案只写一遍。
**关键**：重说不一定长得一样——「我跟你讲」→「我跟你说」、「这这些年」这种
只有一字之差，精确子串匹配永远抓不到，只有跟文案比才看得见。

**路二 · pick_mode 的 B4 候选**（无文案时的主要线索）

```bash
node $SKILL/pipeline/cut/pick_mode.js "$W" --json   # metrics.b4Detail
```

⚠️ 它只找**完全相同**的词序列重复，且 2026-11-03 前有个 bug（读 `s.words` 但
sentence_map 只有 `{startIdx,endIdx}`）导致**每条视频都报 0**。现在已修，
但记住它是**起点不是终点**：它报 0 不等于没有重说。

两条路都过一遍，再进下面的能量验证。

---

定位词级下标：

```bash
node $SKILL/transcribe/scripts/gen_word_detail.js \
  $W/2_分析/sentence_map.json $W/1_转录/subtitles_words.json <句号...>
```

### 1.1 删之前必须做能量验证（2026-10-26 翻车点）

ASR 的词级时间戳是**均匀假时间**，静音区会被幻觉出重复词。看到「XX 就总就总在等」这种词序时：

1. 用 ffmpeg 提取第一遍词对应时间段做 RMS 分析；
2. 若第一遍词落在纯静音区（RMS ≈ 0）→ **ASR 幻觉，不是真重说，不删**；
3. 只有「有可闻语音（RMS > 阈值）」且「与第二遍有语义差异（说错了/卡顿了）」才删。

**漏判优于过删。**

### 1.2 删之后必须做双向边界验证（三个翻车点）

假戳的 start/end 与真实发音边界有偏差，不能只看数字就结束：

| 检查 | 做法 | 修法 |
|---|---|---|
| 删除段**结尾**残留 | 提取删除段后第一个 keep 开头 0.3s 做 RMS | 开头有与字幕不匹配的短音节 → 删除段 end 向后扩 0.05-0.1s |
| 删除段**开头**切早 | 提取删除段前一个 keep 结尾 0.3s 做 RMS | keep 尾部有第一遍词的前半段 → 删除段 start 向前扩 0.05-0.1s（即 keep end 前移） |

实测案例：假戳说「情」结束在 15.13，真实发音在 14.87 就结束，第一遍「就」从 14.93 开始——keep end=15.13 把第一遍「就」的前半段留下了，用户听到残留。

**原则**：宁可多删一点静音，也不能留残留；也不能切到上一个字的尾音。

## 2. 其他词级问题

- **B3 冗余引导**：大家可以看到 / 你看 / 比如说你看一下
- **B2 填充词**：其实 / 就 / 大概 / 这个 / 那个 / 就是 —— **慎用**，很多是正常口语
- **B5 句尾拖音**：视情况删
- `auto_filler.js` 会误删句首「那」：跑 `merge_selections.js` 时**必须传第 4 个参数 subtitles_words.json**，旧删除词才会被本次 delete_idx 覆盖清除

## 3. 边界审查：唯一入口是 gen_boundary_audit.js

```bash
node $SKILL/transcribe/scripts/gen_boundary_audit.js <工作区>/剪口播
```

产出 `2_分析/边界审查/`：`manifest.json` + `AGENT任务.md` + `case_NN.mp3`（切出的待听片段）。

- 多阈值 `silencedetect` 细检，专抓能量算法原理上看不见的：吞词碎片、起音提前、尾音残留
- **幂等**：manifest.json + decisions.json 都存在则直接退出
- ⚠️ **不要用 `pipeline/cut/boundary_audit.py`，2026-11-02 已删除**：实测它是假阴性机器（`compute_rms_segment` 恒返回 0、字头字尾检查因采样不足永不触发、84 段视频跑 240s 跑不完）。两套算法并存只会误导。

## 4. 人工决定只写 decisions.json（2026-11-02 定版）

**禁止直接手改 `3_审核/subtitles_final.json` 的 keeps。** 原因：只要再跑一次 `RUN_STAGE=final`（比如改了断句重跑），`computeFinalKeeps` + `review_boundaries` 就会把手调全部冲掉，而且无提示、无备份。

唯一人工真相源：`2_分析/边界审查/decisions.json`

```json
{ "items": [
  { "ref": "keep#12:end", "action": "extendCut", "newTime": 15.08,
    "reason": "第一遍「就」残留", "evidence": "RMS 0.31@14.93-15.05", "by": "agent" },
  { "ref": "keep#30:start", "action": "待人工", "reason": "软音节无法判定" }
]}
```

**优先级链**（从高到低，写死）：

```
审核定稿 keeps（KEEPS_OVERRIDE） > decisions.json > review_boundaries 自动修正 > computeFinalKeeps
```

`build_review_bundle` 会把 decisions 并入 `edgeOverrides` 随审核包下发，所以手机上用户看到的预览已经包含你的边界决定。

## 5. 算法调参红线（2026-10-26）

不要给切割算法加激进护栏（例如 `Math.max(cursor, ...)`）。试过一次解决「就总残留」，结果切掉了「病」字的开头——**算法是双刃剑，收紧这边就切到那边**。

- 算法保持宽松（`padStart=0.2`，允许 keep 轻微重叠删除段末尾）
- 边界问题由 Agent 用 decisions.json 微调，不要靠改算法解决
- **调参是无底洞**，不要试图调参覆盖所有情况

## 6. 静音衔接余量

默认每句首尾各留 `0.2s` 静音（`SILENCE_PAD` 覆盖，0 = 直接切在静音边界，剪太死）。
开头静音必须剪掉：首段 keep 起点 = 「第一个保留词起音 − SILENCE_PAD」，只收紧不放松（`compute_keeps.js` 的 `clampHeadStart`）。
