#!/usr/bin/env node
/**
 * collect_decision_inputs.js —— A 分支「语义决策」的一次性材料汇总（只读）
 *
 * 为什么存在（2026-11-08 实测事故）：
 *   收件站接一条 191s 的片子，headless Agent 自己做语义决策，
 *   反复 skill_view / search_files / cat 各种文件，跑了 32 次模型调用、
 *   32 分钟，上下文从 23K 膨胀到 140K token，审核包迟迟没发出来。
 *   脚本侧（转录）只花了约 30 秒，瓶颈全在「Agent 逐文件探索」。
 *
 * 本脚本把 Agent 需要的材料合成【一份】紧凑输入，让它一次读完、一次写完，
 * 把 LLM 往返压到个位数。它【只读】，不改任何决策产物，也不替 Agent 做判断。
 *
 * 用法: node collect_decision_inputs.js <工作区>/剪口播 [输出路径]
 * 默认输出: <工作区>/剪口播/2_分析/决策输入.md
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ws = process.argv[2];
if (!ws || !fs.existsSync(ws)) {
  console.error('用法: node collect_decision_inputs.js <工作区>/剪口播 [输出路径]');
  process.exit(1);
}
const outPath = process.argv[3] || path.join(ws, '2_分析', '决策输入.md');
const readJSON = (p, fb) => {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fb; }
};
const readText = (p, fb) => {
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { return fb; }
};
const p = (...a) => path.join(ws, ...a);
// 给 Agent 的自检命令用绝对路径（headless 不一定设了 $SKILL），可直接复制执行
const skillRoot = path.resolve(__dirname, '..', '..');
const fmt = (n) => Number(n || 0).toFixed(2);

const words = readJSON(p('1_转录', 'subtitles_words.json'), []);
const speech = readJSON(p('2_分析', 'speech_errors.json'), {});
const autoSel = readJSON(p('2_分析', 'auto_selected.json'), []);
const sentenceMap = readJSON(p('2_分析', 'sentence_map.json'), []);
const analysis = readText(p('2_分析', 'analysis.txt'), '');
const diff = readJSON(p('2_分析', '文案差异.json'), null);
const silence = readJSON(p('3_审核', 'silence_periods.json'), []);
const script = readJSON(p('1_转录', 'feishu_script.json'), null);
const matchStatus = readJSON(p('1_转录', 'feishu_match_status.json'), {});
const data = readJSON(p('3_审核', 'data.json'), {});

const voiced = words.filter(w => w && !w.isGap);
let duration = voiced.length ? (voiced[voiced.length - 1].end || 0) : (data.duration || 0);
// 真实原片时长优先用 ffprobe：notify_review 的 --duration 直接用，
// 省掉 Agent 为此再多跑一次工具调用（预算内每一次都算数）。
try {
  const assetDir = path.join(path.dirname(ws), '素材');
  const vids = fs.readdirSync(assetDir).filter(f => /\.(mp4|mov|m4v|mkv)$/i.test(f));
  if (vids.length) {
    const raw = require('child_process').execFileSync('ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1',
       path.join(assetDir, vids[0])], { encoding: 'utf8' }).trim();
    const d = parseFloat(raw);
    if (d > 0) duration = d;
  }
} catch (e) { /* 取不到就沿用词级推算值 */ }
const asrText = voiced.map(w => w.text || '').join('');

// ── 句子表：analysis.txt 的「N: 文本」+ sentence_map 的词下标 → 时间码 ──
const sentences = [];
for (const line of analysis.split(/\r?\n/)) {
  const m = /^(\d+):\s*(.*)$/.exec(line.trim());
  if (!m) continue;
  const idx = Number(m[1]);
  const seg = sentenceMap[idx];
  let t0 = '', t1 = '';
  if (seg && words[seg.startIdx]) {
    t0 = fmt(words[seg.startIdx].start);
    const ew = words[seg.endIdx] || words[seg.startIdx];
    t1 = fmt(ew.end);
  }
  sentences.push({ n: idx, t0, t1, text: m[2] });
}

// ── B4 句中重说候选：4 词窗口在 20 词内再次出现 ──
const repeats = [];
const seen = new Map();
for (let i = 0; i + 4 <= words.length; i++) {
  const key = words.slice(i, i + 4).map(w => (w && w.text) || '').join('');
  if (!key || key.length < 3) continue;
  const prev = seen.get(key);
  if (prev !== undefined && i - prev <= 20) {
    const text = words.slice(prev, Math.min(i + 4, words.length)).map(w => (w && w.text) || '').join('');
    repeats.push({ from: prev, to: Math.min(i + 4, words.length) - 1, text: text.slice(0, 60) });
  }
  seen.set(key, i);
}
// 合并重叠区间，避免同一处重说刷屏
const merged = [];
for (const r of repeats) {
  const last = merged[merged.length - 1];
  if (last && r.from <= last.to) {
    last.to = Math.max(last.to, r.to);
    if (r.text.length > last.text.length) last.text = r.text;
  } else merged.push({ ...r });
}

const longSilence = (Array.isArray(silence) ? silence : [])
  .filter(s => (s.end - s.start) >= 0.35)
  .slice(0, 40);

const lines = [];
lines.push('# A 分支 · 语义决策输入（脚本自动生成，只读汇总）');
lines.push('');
lines.push(`- 生成时间：${new Date().toISOString()}`);
lines.push(`- 工作区：\`${ws}\``);
lines.push(`- 时长：${fmt(duration)}s（notify_review 的 --duration 直接用这个值）｜ 词数：${words.length} ｜ 识别稿字数：${asrText.length}`);
lines.push(`- 文案模式：${script
  ? (script.source === 'local'
      ? `**script（本地文案兜底）**（${script.local_path || '本地文件'}${script.local_block ? ' · ' + script.local_block : ''}，匹配度 ${fmt((script.match_score || 0) * 100)}%）`
      : `**script**（精确逐字稿 ${script.record_id || ''}，匹配度 ${fmt((script.match_score || 0) * 100)}%）`)
  : '**ASR-only**（无精确逐字稿，重说/口误漏剪风险更高）'}`);
if (!script && matchStatus.reason) lines.push(`- 未匹配原因：\`${matchStatus.reason}\` — ${matchStatus.message || ''}`);
lines.push('');
lines.push('> 这份文件是【唯一】需要通读的输入。不要再去逐个 cat 其它分析文件、不要反复加载 skill。');
lines.push('');
lines.push('## 1. 自动预删（脚本已算，需你复核／追加）');
lines.push('');
lines.push(`- \`auto_selected.json\`：${autoSel.length} 个词下标（气口/口癖）`);
lines.push(`- \`speech_errors.json.delete_idx\`：${JSON.stringify(speech.delete_idx || [])}`);
if (speech.agent_notes) lines.push(`- 已有 Agent 备注：${speech.agent_notes}`);
lines.push('');
lines.push('## 2. 句子表（编号 ｜ 起止秒 ｜ 文本）');
lines.push('');
lines.push('```');
for (const s of sentences) lines.push(`${String(s.n).padStart(3)} | ${s.t0.padStart(6)}-${s.t1.padStart(6)} | ${s.text}`);
lines.push('```');
lines.push('');
// 2026-11-11 分行前置：以前只给句子表 + 差异清单，Agent 写断句时看不到文案全文，
// 逐字对齐校验经常失败、静默回退成「按文案标点切分」，语义断句等于没做。
// 现在两份稿一次给全；断好的行会随审核包给用户看，还能手动合并／拆分。
const scriptFull = (script && typeof script.script === 'string') ? script.script.trim() : '';
// ── 2.2 识别稿的识别错误更正（2026-11-11 建、2026-11-12 改口径：Agent 写断句之前必须先修正）──
// 口径：字幕里的错字是 ASR 把字认错了，不是用户写错/说错；飞书逐字稿是正字来源。
// `错别字更正.json` 是历史文件名，语义＝「识别稿识别错误更正表」，暂不重命名（牵动多个脚本）。
// 以前决策输入完全不提 corrections：有文案时脚本已自动改了 20~40 处，Agent 看不见、
// 写断句时又自己猜一遍；ASR-only 时更是没人要求它写 corrections，识别错误一路带进字幕。
const corrObj = readJSON(p('1_转录', 'script_corrections.json'), null);
const autoCorr = (corrObj && corrObj.corrections) || {};
const autoEntries = Object.entries(autoCorr);
lines.push('## 2.2 识别稿的识别错误更正（第一步：先修正，再写断句）');
lines.push('');
lines.push('> 口径：用户按文案逐字稿说，字幕里的错字是**语音识别（ASR）认错了字**，不是用户写错；文案逐字稿（飞书表匹配 / 本地文件夹兜底）是最准确的正字来源。`错别字更正.json` 是历史文件名，语义＝「识别错误更正表」。');
lines.push('> **流程**：**由你按语义判断**哪些是 ASR 认错、哪些是用户多说/少说，以文案逐字稿的正字纠正识别稿 → 得到「字对了、仍跟着实际语音」的文本 → **再由你按语义**分行断句成字幕。**不要求程序化完成**：脚本自动更正（下方列表）只是起点/候选，全局对齐会滑位，你可以覆盖、撤销、补充；自检只核验「你的判断有没有落到词表」，不替你判断语义。');
lines.push('> **音画同步**：识别稿多出/少了一两个字＝用户多说/少说，不影响原意时字幕**酌情保留，不硬删也不硬补**；只有整句重说/口误碎片才删。');
lines.push('');
if (autoEntries.length) {
  lines.push(`脚本已按文案自动修正 **${autoEntries.length}** 处识别错误（只改文本、不动时间戳，**已生效，别重复写**）：`);
  lines.push('');
  lines.push('```');
  const showCorr = autoEntries.slice(0, 40);
  lines.push(showCorr.map(([k, v]) => `#${k}→${v}`).join('  '));
  if (autoEntries.length > showCorr.length) lines.push(`… 共 ${autoEntries.length} 处（其余略）`);
  lines.push('```');
} else {
  lines.push('脚本没有自动修正（ASR-only，或文案对齐覆盖不足）——**识别错误全部靠你按语义判断**。');
}
lines.push('');
lines.push('**写 `字幕断句.json` 之前，先做完这件事**：');
lines.push('');
if (scriptFull) {
  lines.push('1. 对照 §2.5 的**文案逐字稿（飞书/本地兜底）**逐句看识别稿（§2 句子表 ＋ §3 文案差异）：');
  lines.push('   - **认错**（同音/形近/口音字被 ASR 识别成别的字）：把「词下标 → 正字」补进 `错别字更正.json`；');
  lines.push('   - **多说 / 重说**：整句重说、口误碎片才进 `speech_errors.json` 的 `delete_idx` 删掉；只是多出一两个不影响原意的字词，**字幕跟实际语音、保音画同步，酌情保留**，别靠改字盖住；');
  lines.push('   - **少说**（文案有、她没说的字）：不要硬补，字幕跟实际语音。');
} else {
  lines.push('1. ASR-only：按语义判断同音误识别（人名/术语/方言字优先；背景资料 misreads 那批已机械纠正），');
  lines.push('   把「词下标 → 正字」补进 `错别字更正.json`；拿不准的宁可不改（字幕与语音一致性优先）。');
}
lines.push('2. 写完跑一次确定性合并（**别自己手改** `script_corrections.json`，容易写坏 matched/coverage 字段）：');
lines.push('```bash');
lines.push(`node "${skillRoot}/pipeline/cut/merge_corrections.js" "${ws}"`);
lines.push('```');
lines.push('3. **然后**才写 `字幕断句.json`，断句行必须用你刚定的正字，不要用识别稿里被认错的字。');
lines.push('   **断句是纯文本、只定分行**：在断句里写对正字**不算**修正了识别错误——审核页／成片字幕的文字只认 `words.json` + `script_corrections.json`。');
lines.push('   必须走「更正表 → `merge_corrections.js` → `script_corrections.json`」这条链；`validate_decisions.js` 会逐字比对断句与最终词表，一对一单字差异没落地直接 **FAIL**（附词下标和正字）。');
lines.push('');
lines.push('`2_分析/错别字更正.json` —— 只放你要补/改的条目（没有就写 `{"corrections":{}}`）：');
lines.push('```json');
lines.push('{"corrections":{"229":"到","410":"创作者"}}');
lines.push('```');
lines.push('- 下标 = `1_转录/subtitles_words.json` 的词下标（就是 §2 句子表里词的位置）；正字写最终要显示的字。');
lines.push('- 脚本自动改过、你认为改错了的，就在这里写回你要的值（你的会覆盖脚本的）。');
lines.push('');
lines.push('## 2.5 分行断句对照材料（写 `字幕断句.json` 必读）');
lines.push('');
lines.push('**① 文案逐字稿**（飞书多维表格 / 本地文件夹兜底，来源见本文件头部；用户自己写的，标点＝她标的气口，文本以它为准）：');
lines.push('```text');
lines.push(scriptFull || '（本条 ASR-only：没有文案逐字稿，只能以识别稿为基准）');
lines.push('```');
lines.push('');
lines.push('**② 识别稿全文**（词级拼接，含 ASR 错字；口播现场发挥只在这里）：');
lines.push('```text');
lines.push(asrText);
lines.push('```');
lines.push('');
lines.push('**断句规则**：按语义理解分行，**绝不按字数硬切**；断点落在句意边界（转折、因果、列举、语气停顿），'
  + '每行贴近 16 字，不许劈开词（「散场」「14年」「一样」）；行文本用正字、纯文本不带标点与引号。');
if (scriptFull) {
  lines.push('两份稿有出入时**以文案为准**，识别稿里多出来的现场发挥不要硬塞进行里。');
} else {
  lines.push('**本条没有文案逐字稿（ASR-only）**：就以识别稿为基准做语义断句——按句意、转折、列举、语气停顿分，'
    + '同音错字不用你改（审核页会改），但行必须断在语义边界上，宁可略长也不许按字数切。');
}
lines.push('这分好的行会随审核包给用户逐行看、她还能手动合并／拆分，出片按她审过的分行执行。'
  + '导出会按 LCS 投影到审核页定版文本：差几个字也能对齐，差太多（>15%）就退回机械切分——那等于你的语义断句白做。');
lines.push('');
lines.push('## 3. 文案差异（识别稿里有、文案里没有的片段 = 重说硬信号）');
lines.push('');
if (diff) {
  const items = Array.isArray(diff) ? diff : (diff.items || diff.diffs || []);
  if (items.length) {
    for (const d of items.slice(0, 40)) {
      lines.push(`- ${JSON.stringify(d).slice(0, 220)}`);
    }
  } else lines.push('- （差异清单为空）');
} else lines.push('- （无精确逐字稿，本项跳过；请靠句子表 + 重复候选判断）');
lines.push('');
lines.push('## 4. 相邻重复候选（B4 起点，只查完全相同；不完全相同的重说仍要你通读）');
lines.push('');
if (merged.length) {
  for (const r of merged.slice(0, 20)) lines.push(`- 词 ${r.from}–${r.to}：\`${r.text}\``);
} else lines.push('- （脚本未检出完全相同的相邻重复）');
lines.push('');
lines.push('## 5. 静音段 ≥ 0.35s（边界调整参考，最多 40 条）');
lines.push('');
lines.push(longSilence.map(s => `${fmt(s.start)}–${fmt(s.end)}`).join(' · ') || '（无）');
lines.push('');
lines.push('## 6. 封面候选时间点（选一个，写进 封面.json 的 time）');
lines.push('');
lines.push([2, 3, 5, Math.round(duration * 0.25), Math.round(duration * 0.5)]
  .filter((v, i, a) => v > 0 && v < duration && a.indexOf(v) === i)
  .map(v => `${v}s`).join(' · '));
lines.push('');
lines.push('## 7. 重说判定铁律（写 delete_idx 前逐条核对 · 2026-11-10 事故后新增）');
lines.push('');
lines.push('- **重说/重复一律保留最后一遍**：删【先出现】的那一遍，保留后面更完整的版本。第 2 节句子表里时间更早、词下标更小的那遍才是「首试」。');
lines.push('- **方向对 ≠ 下标对**：`decisions.json` 理由写「删首试、留完整版」时，`delete_idx` 必须填首试那遍的下标（更小的一组）。曾出现理由完全正确、却把下标填成第二遍，结果删掉了该留的完整版、留了首试。');
lines.push('- **删除下标必须连续覆盖整句**：整句里每一个字都要进 `delete_idx`，中间漏一个字会把删除段切成两截；`computeFinalKeeps` 的吞词护栏会丢弃不连续的前半截，结果就是「页面画了删除线、音频里那几个字还在播」。');
lines.push('- 填完立刻用第 2 节句子表的起止秒自检：删的那组时间整体在保留组之前，且组内没有空洞。');
lines.push('');
lines.push('## 8. 你需要产出的文件（严格按下面 schema 一次写齐）');
lines.push('');
lines.push('**5 个文件**，按这个顺序写：**① 错别字更正 → ② 边界/删除决策 → ③ 口误 → ④ 断句 → ⑤ 封面**。');
lines.push('④ 断句必须最后写——它要用 ① 定下来的正字（详见 §2.2）。路径都相对 `<工作区>/剪口播`。');
lines.push('写齐后先跑合并（① → script_corrections.json）再跑第 10 节的自检，别自己写临时校验脚本。');
lines.push('');
lines.push('`2_分析/错别字更正.json` —— 先修字（没有要补的就写 `{"corrections":{}}`）');
lines.push('```json');
lines.push('{"corrections":{"229":"到","410":"创作者"}}');
lines.push('```');
lines.push('- 下标 = `1_转录/subtitles_words.json` 的词下标；正字写最终显示的字。脚本已自动改过的不必重复写，你认为脚本改错的写回你的值。');
lines.push('- 写完跑：`node pipeline/cut/merge_corrections.js "<工作区>/剪口播"`（别手改 `script_corrections.json`）。');
lines.push('');
lines.push('`2_分析/边界审查/decisions.json` —— 每条删除/保留决策一句话理由');
lines.push('```json');
lines.push('{"items":[{"ref":"w253-270","action":"delete","reason":"B4 句中重说，删首试留完整版","by":"agent"},');
lines.push('          {"ref":"w288","action":"keep","reason":"自动口癖误标「那」，撤销删除","by":"agent"}]}');
lines.push('```');
lines.push('- `ref` 只能是 `w<起>-<止>` 或 `w<单个下标>`；`action` 用 `delete` / `keep`；`reason` 必填；`by` 填 `agent`。');
lines.push('');
lines.push('`2_分析/speech_errors.json` —— 删除词下标（改前先备份）');
lines.push('```json');
lines.push('{"delete_sentences":[],"delete_idx":[253,254,255,435,436]}');
lines.push('```');
lines.push(`- \`delete_idx\` 是**整数**词下标数组，词表共 ${words.length} 个词（\`1_转录/subtitles_words.json\`）。整句删除必须连续覆盖、中间别漏字；不同处之间允许有间隔。`);
lines.push('');
lines.push('`2_分析/字幕断句.json` —— 按 §2.5 两份稿对比后的语义组分行，逐字对齐');
lines.push('```json');
lines.push('{"lines":["我卵巢癌中晚期14年了","人这一辈子短得很就跟赶一趟场一样"]}');
lines.push('```');
lines.push('- 每行纯文本，**不要带引号字符**（带引号会让字符对齐静默回退），标点也尽量不带；每行贴近 16 字。');
lines.push('- 按语义断点分行，不按字数硬切；这版分行会随审核包给用户逐行审核，出片以她审过的为准（见 §2.5）。');
lines.push('');
lines.push('`2_分析/封面.json` —— 封面钩子 + 3 条候选');
lines.push('```json');
lines.push('{"title":"卵巢癌中晚期14年了","time":5,"candidates":["卵巢癌中晚期14年了","健康活着就赢过好多人","别拿别个的尺子量自己"]}');
lines.push('```');
lines.push('- `title` 第一人称、≤14 字；`time` 是选帧锚点秒数；`candidates` 给 3 条、角度错开。');
lines.push('');
lines.push('## 9. 无人值守纪律（2026-11-11 修订：只管绕路，不卡次数）');
lines.push('');
lines.push('- **不设模型往返 / 工具调用次数上限**。语义决策是整条链唯一需要判断力的环节，重说多、句子长就多跑几轮；别为省次数草率收口，更不许「超预算就改用脚本默认决策」——那等于拿质量换时间。');
lines.push('- 只读这一份文件；**禁止** `skill_view` / `search_files` 翻规则、禁止逐文件 cat 素材、禁止把整篇逐字稿反复贴回上下文。2026-11-08 的 32 次调用大半耗在重复读规则上，上下文因此涨到 140K token。');
lines.push('- 把 5 个文件按 ①→⑤ 顺序写齐（① 更正表先跑 merge，④ 断句最后写），按第 7 节自检 `delete_idx` 连续无空洞；写完立刻跑确定性收尾命令，不要再做开放式的「再检查一下」。');
lines.push('- 拿不准的重说可以逐案听审，结论一次性写回；不必为了少一次往返跳过听审。');
lines.push('- 决策只落 `decisions.json`，不要手改 `subtitles_final.json` 的 keeps。');
lines.push('- 模型单次推理 3~8 分钟属正常，慢 ≠ 失败，不需要主动降级。');
lines.push('');
lines.push('## 10. 写完先自检（别手写临时校验脚本）');
lines.push('');
lines.push('5 个文件**全部写完**后，跑这一条命令（只读，不改任何文件）：');
lines.push('```bash');
lines.push(`node "${skillRoot}/pipeline/cut/validate_decisions.js" "${ws}"`);
lines.push('```');
lines.push('- 输出逐项 `[PASS]/[FAIL]/[WARN]` 并指出具体文件、下标或行号。**有 FAIL 就按提示就地改，改完重跑自检，通过后才进第 ④ 步**；WARN 自己核对一眼即可，不阻断。');
lines.push('- **不要**自己手写临时 Python/Node 校验代码：2026-11-11 实测两次返工都是校验代码本身出错（一次先去读还没写出来的 `decisions.json`，一次漏了个括号），白烧两轮模型推理。');
lines.push('- 自检只查机器能确定的事（格式 / 下标 / 引号 / 封面）；语义判断仍是你的活，别为了「全 PASS」改掉正确决策。');
lines.push('');

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, lines.join('\n'));
console.log(`✅ 决策输入已汇总 → ${outPath}`);
console.log(`   句子 ${sentences.length} 行 ｜ 重复候选 ${merged.length} 处 ｜ 长静音 ${longSilence.length} 段 ｜ 文案模式 ${script ? 'script' : 'asr-only'}`);
