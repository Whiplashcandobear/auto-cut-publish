#!/usr/bin/env node
/**
 * 步骤 5.3 · AI 整句口误判定（自动版，v2：对比精确逐字稿）
 *
 * 核心变化（方案 §流程步骤3「校正」+ 用户澄清）：
 *   现在我们已经从飞书拿到用户写的【精确逐字稿 / 文案】（feishu_script.json），
 *   它是「唯一真相源」。本步把「实际口播（ASR）」与「精确逐字稿」一起交给 LLM，
 *   让模型对比「说了什么」vs「该说什么」，从而精准定位：
 *     - 临场跑题 / 说错 / 与文案矛盾的内容（文案里没有或相反）—— 强口误信号
 *     - 重复重说、残句、句内卡顿、仅含语气词的整句（规则.md A 节）
 *   同时保留「漏删优于过删」与「ASR 同音错词不算口误」的约束。
 *
 * 输入：
 *   必填: <sentence_map.json> <subtitles_words.json> <speech_errors.json>
 *   可选: <feishu_script.json>  —— 精确逐字稿；缺省时自动探测
 *         words 文件同目录下的 feishu_script.json（即 1_转录/feishu_script.json）。
 *         若仍找不到 / 无 AGNES_API_KEY / 调用失败 → 退回 v1 自检模式，由人工审核兜底（不阻塞管线）。
 *
 * 复用 AI剪口播 skill 的 Agnes LLM 封装（lib/llm_break.js 的 loadAgnesConfig + callAgnes）。
 *
 * 用法: node llm_judge_sentences.js <sentence_map.json> <subtitles_words.json> <speech_errors.json> [feishu_script.json]
 */

'use strict';

const fs = require('fs');
const path = require('path');

const LLM = require(path.join(__dirname, '..', '..', 'transcribe', 'scripts', 'lib', 'llm_break.js'));

// 先摘出 --dry-run 标记，避免它占据位置参数
const isDryRun = process.argv.includes('--dry-run');
const posArgs = process.argv.slice(2).filter(a => a !== '--dry-run');

const mapFile = posArgs[0];
const wordsFile = posArgs[1];
const errorsFile = posArgs[2];

if (!mapFile || !wordsFile || !errorsFile) {
  console.error('用法: node llm_judge_sentences.js <sentence_map.json> <subtitles_words.json> <speech_errors.json> [feishu_script.json]');
  process.exit(1);
}

// 精确逐字稿：显式传入优先；否则自动探测 words 文件同目录下的 feishu_script.json
const scriptFile = posArgs[3]
  || path.join(path.dirname(wordsFile), 'feishu_script.json');

const skillDir = process.env.SKILL_DIR
  || path.resolve(__dirname, '..', '..', 'transcribe');

// —— 1. 加载 Agnes 配置；无 key 直接跳过 ——
const cfg = LLM.loadAgnesConfig(skillDir);
if (!cfg.key) {
  console.warn('⚠️ 未配置 AGNES_API_KEY，跳过 AI 整句判定（由人工审核兜底）。');
  process.exit(0);
}

// —— 2. 重建句子文本 ——
const sentenceMap = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
const words = JSON.parse(fs.readFileSync(wordsFile, 'utf8'));

function sentenceText(s) {
  let t = '';
  for (let i = s.startIdx; i <= s.endIdx && i < words.length; i++) {
    const w = words[i];
    if (w && !w.isGap) t += (w.text || '');
  }
  return t;
}

const sentences = sentenceMap.map((s, i) => ({ idx: i, text: sentenceText(s) }));
const nonEmpty = sentences.filter(s => s.text.trim().length > 0);

// —— 3. 抽取规则.md 的 A 节作为判定标准 ——
function extractSection(md, startMarker, endMarker) {
  const i = md.indexOf(startMarker);
  if (i < 0) return md;
  const j = md.indexOf(endMarker, i);
  return j < 0 ? md.slice(i) : md.slice(i, j);
}
let rulesMd = '';
const rulesPath = path.join(skillDir, '用户习惯', '规则.md');
try {
  const full = fs.readFileSync(rulesPath, 'utf8');
  rulesMd = extractSection(full, '## A. 整句删除规则', '## B.');
} catch (e) {
  rulesMd = 'A1 重复/重说；A2 残句；A3 句内卡顿；A4 仅含语气词的整句 → 整句删除。';
}

// —— 4. 读取精确逐字稿（可选）——
let scriptText = null;
try {
  if (fs.existsSync(scriptFile)) {
    const obj = JSON.parse(fs.readFileSync(scriptFile, 'utf8'));
    // match_feishu_script.js 产物: { script, record_id, ... }（也可能用 text / 文案 命名）
    scriptText = (typeof obj === 'string') ? obj
      : (obj && typeof obj.script === 'string') ? obj.script
      : (obj && typeof obj.text === 'string') ? obj.text
      : (obj && typeof obj.文案 === 'string') ? obj.文案
      : null;
    if (scriptText) scriptText = scriptText.trim();
  }
} catch (e) {
  scriptText = null;
}
const compareMode = !!scriptText;

// —— 5. 组装 prompt ——
const numbered = nonEmpty.map(s => `${s.idx + 1}. ${s.text}`).join('\n');

let system, user;
if (compareMode) {
  // v2：对比精确逐字稿
  system = '你是口播视频剪辑助手。我会给你两份材料：① 用户写的【精确逐字稿】（她精心准备、认为正确的文案，视为「标准答案 / 真相」）；② 实际口播的【逐句 ASR 文本】（按编号）。请你对比「实际说的」和「应该说的」，找出应该整句删除的句子编号。严格按规则执行，只输出 JSON 数组，不要输出任何其他文字、注释或 Markdown。';
  user =
`【精确逐字稿 · 标准（请以此为准）】
${scriptText}

【实际口播内容 · ASR 识别（按句编号；可能有同音错字，如"卵"实为"原"）】
${numbered}

判定标准（整句删除规则）：
${rulesMd}

对比要点：
- 精确逐字稿是用户写好的正确内容。实际口播若说了【文案里没有的 / 跑题的 / 明显说错的 / 与文案矛盾的】内容，这些句子是强口误信号，应标记整句删除。
- 仍适用 A 节整句删除：重复重说、残句、句内卡顿、仅含语气词的整句。
- ASR 同音错字本身不是口误，不要因为看到错字就把句子当口误删掉；但如果整句意思明显跑偏 / 说错，则标记。
- 用户可能有合理的同义改写或补充发挥，这类不要删（文案是参考，不是逐字背诵要求）。
- 漏删优于过删：拿不准的句子保留。

要求：返回应整句删除的句子编号（使用上面显示的 1-based 编号）的 JSON 数组，例如 [3, 7, 12]。
若无任何整句口误，返回 []。只输出 JSON 数组，不要注释、不要 Markdown 代码块。`;
} else {
  // v1：无精确逐字稿时退回自检（原逻辑）
  system = '你是口播视频剪辑助手，负责识别「整句口误」并给出应整句删除的句子编号。' +
    '严格按规则执行，只输出 JSON 数组，不要输出任何其他文字、注释或 Markdown。';
  user =
`下面是按编号排列的句子（编号 = 句子序号，从 1 开始）。请判断哪些整句应被整句删除。

判定标准（只适用以下「整句删除」规则，不适用词级口癖）：
${rulesMd}

重要前提：
- 文本是 ASR 语音转录，会有同音错词、专有名词识别错误（如 "卵" 实际是 "原"、"卡巴西" 实际是 "Karpathy"）。不要纠正这些错字，也不要因为看到错字就把句子当口误删掉。
- 你只判断"原话有没有口误"（重复、残句、卡顿、仅含语气词），不判断"转录文字是否正确"。
- 词级口癖（单字语气词、然后、对、呢等）由其他步骤单独处理，本步不删。
- 漏删优于过删：不确定的句子保留。

句子列表：
${numbered}

要求：返回应整句删除的句子编号（使用上面显示的 1-based 编号）的 JSON 数组，例如 [3, 7, 12]。
若无任何整句口误，返回 []。只输出 JSON 数组，不要注释、不要 Markdown 代码块。`;
}

// —— 5.5 dry-run：仅打印将要发给 LLM 的内容，不消耗 token ——
if (process.argv.includes('--dry-run')) {
  console.log(`[dry-run] compareMode = ${compareMode ? '对比精确逐字稿' : '无文案自检'}`);
  if (compareMode) console.log(`[dry-run] 精确逐字稿来源: ${scriptFile}（${scriptText.length} 字）`);
  console.log(`[dry-run] 句子总数: ${sentences.length}（非空 ${nonEmpty.length}）`);
  console.log('──────────── system ────────────');
  console.log(system);
  console.log('──────────── user ────────────');
  console.log(user);
  process.exit(0);
}

// —— 6. 调用 Agnes（带重试）——
async function main() {
  let raw = '', arr = null, lastErr = null;
  for (let attempt = 0; attempt < 2 && !arr; attempt++) {
    const prompt = attempt
      ? user + '\n\n注意：你上一次的输出无法解析为 JSON 数组，请严格只输出一个 JSON 整数数组，例如 [3,7,12]。\n\n'
      : user;
    try {
      raw = await LLM.callAgnes({ ...cfg, prompt });
      const t = String(raw).trim();
      const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
      let s = fence ? fence[1].trim() : t;
      const a = s.match(/\[[\s\S]*\]/);
      if (a) s = a[0];
      const parsed = JSON.parse(s);
      if (!Array.isArray(parsed)) throw new Error('不是数组');
      arr = parsed.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= sentences.length);
    } catch (e) {
      lastErr = e;
      if (attempt === 0) console.warn('⚠️ AI 整句判定第 1 次调用失败/解析异常，重试 1 次: ' + e.message);
    }
  }
  if (!arr) {
    console.warn('⚠️ AI 整句判定重试仍失败，跳过（由人工审核兜底）: ' + (lastErr && lastErr.message));
    process.exit(0);
  }

  // 1-based → 0-based，并只保留非空句
  const aiSet = new Set(arr.map(n => n - 1).filter(i => sentences[i] && sentences[i].text.trim().length > 0));

  // —— 7. 合并进 speech_errors.json（保留已有 manual 条目）——
  let errors = { delete_sentences: [], delete_idx: [] };
  if (fs.existsSync(errorsFile)) {
    try { errors = JSON.parse(fs.readFileSync(errorsFile, 'utf8')); } catch (e) { /* 损坏则重建 */ }
    if (Array.isArray(errors)) errors = { delete_sentences: errors, delete_idx: [] };
    if (!Array.isArray(errors.delete_sentences)) errors.delete_sentences = [];
    if (!Array.isArray(errors.delete_idx)) errors.delete_idx = [];
  }
  const merged = new Set([...errors.delete_sentences, ...aiSet]);
  errors.delete_sentences = [...merged].sort((a, b) => a - b);

  fs.writeFileSync(errorsFile, JSON.stringify(errors, null, 2));
  const mode = compareMode ? '（对比精确逐字稿模式）' : '（无文案自检模式）';
  console.log(`✅ AI 整句判定${mode}：标记 ${aiSet.size} 句待整句删 (0-based 下标: ${[...aiSet].sort((a,b)=>a-b).join(', ')})`);
}

main().catch(e => {
  console.warn('⚠️ AI 整句判定异常，跳过（由人工审核兜底）: ' + e.message);
  process.exit(0);
});
