#!/usr/bin/env node
/**
 * 步骤 5.0b · 由精确逐字稿生成「词级更正映射」（供字幕导出按文案校正文本，时间戳不变）
 *
 * 输入:
 *   1_转录/subtitles_words.json  (ASR 词级稿，含时间戳 —— 识别稿，只读)
 *   1_转录/feishu_script.json    (match_feishu_script.js 解析出的精确逐字稿)
 * 输出:
 *   1_转录/script_corrections.json
 *   {
 *     "matched": true,
 *     "record_id": "rec...",
 *     "coverage": 0.95,            // 被更正词数 / 总词数
 *     "corrections": { "<wordIdx>": "<正确文本>", ... },   // 词 idx（含 gap 位，与 data.json.words 对齐）
 *     "fixes": [ { "wi": 44, "original": "5", "corrected": "五" }, ... ]
 *   }
 *
 * 原理:
 *   - Needleman-Wunsch 把「精确逐字稿(去标点)」对齐到「ASR 去标点串」，
 *     替换代价(<)删除/插入 ⇒ 同音错字（5↔五、遭过↔遭罪）作为【单步替换】而非 del+ins，
 *     干净地以正确字替换错误字，且词归属(时间戳)不乱。
 *   - 对齐结果按 ASR 词索引归并：每个 ASR 词拿到它对应的精确逐字稿字符 → 作为该词更正文本。
 *   - 时间戳完全沿用 ASR（下游 buildSubtitleContent 的 corrections 机制：只改文本不动 timing）。
 *
 * 设计定位（呼应方案）：识别稿只用于匹配+对比；精确逐字稿是唯一真相源。本步把真相源"贴回"
 * 到 ASR 的时间轴上，使字幕文本=精确逐字稿、时间轴=真实朗读，互不破坏。
 *
 * 用法: node build_script_corrections.js <BASE_DIR/剪口播> [--force] [--dry-run]
 */

'use strict';

const fs = require('fs');
const path = require('path');

const SCRIPT_DIR = __dirname;
const args = process.argv.slice(2);
let baseDir = null, force = false, dryRun = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--force') force = true;
  else if (args[i] === '--dry-run') dryRun = true;
  else if (!baseDir) baseDir = args[i];
}
if (!baseDir || !fs.existsSync(baseDir)) {
  console.error('用法: node build_script_corrections.js <BASE_DIR/剪口播> [--force] [--dry-run]');
  process.exit(1);
}

const wordsFile = path.join(baseDir, '1_转录', 'subtitles_words.json');
const scriptFile = path.join(baseDir, '1_转录', 'feishu_script.json');
const outFile = path.join(baseDir, '1_转录', 'script_corrections.json');

if (!fs.existsSync(wordsFile)) { console.error('✗ 找不到转录稿: ' + wordsFile); process.exit(1); }
if (!fs.existsSync(scriptFile)) {
  console.log('· 未找到 feishu_script.json（步骤 5.0 未匹配到文案），跳过更正映射生成（字幕沿用识别稿）。');
  process.exit(0);
}
if (fs.existsSync(outFile) && !force) {
  console.log('· 检测到已有 script_corrections.json，跳过（用 --force 重新生成）。');
  process.exit(0);
}

// 2026-11-10 修复（字幕串位事故）：原来只去 \s，。、！？；：…—— ，**漏了引号/括号**。
// 文案里 `人家一句"你们家日子过得好"` 的两个引号活下来进了比对流，被当成「文案有、识别稿没有」
// 的字插入，挂到最近词上 → script_corrections 里出现 `319: 句"` / `328: 好"`，
// 成片字幕变成 `好"句"一样都带不进病房`（多了已删除的「好」和两个引号）。
// 口径与 export_final_subtitles.js 的 PUNCT_RE 保持一致：任何标点都不参与逐字对齐。
const PUNCT_ALL = /[\s，。、！？；：,.!?;:…—·“”‘’"'（）()《》〈〉【】\[\]～~]/g;
const PUNCT_TEST = /[\s，。、！？；：,.!?;:…—·“”‘’"'（）()《》〈〉【】\[\]～~]/;
function normalize(s) { return (s || '').replace(/<br>/gi, '').replace(PUNCT_ALL, ''); }

// Needleman-Wunsch 全局编辑对齐（替换代价 < 删除/插入）
function alignNW(a, b) {
  const n = a.length, m = b.length;
  const MATCH = 2, SUB = -1, GAP = -2;
  const W = m + 1;
  const dp = new Int32Array((n + 1) * W);
  const ptr = new Uint8Array((n + 1) * W); // 0=diag(match/sub) 1=del 2=ins
  const idx = (i, j) => i * W + j;
  for (let j = 0; j <= m; j++) dp[idx(0, j)] = GAP * j;
  for (let i = 1; i <= n; i++) {
    dp[idx(i, 0)] = GAP * i;
    for (let j = 1; j <= m; j++) {
      const diag = dp[idx(i - 1, j - 1)] + (a[i - 1] === b[j - 1] ? MATCH : SUB);
      const del = dp[idx(i - 1, j)] + GAP;
      const ins = dp[idx(i, j - 1)] + GAP;
      let best = diag, p = 0;
      if (del > best) { best = del; p = 1; }
      if (ins > best) { best = ins; p = 2; }
      dp[idx(i, j)] = best;
      ptr[idx(i, j)] = p;
    }
  }
  const ops = [];
  let i = n, j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const p = ptr[idx(i, j)];
      if (p === 0) { ops.push({ s: a[i - 1], t: b[j - 1], type: a[i - 1] === b[j - 1] ? 'match' : 'sub' }); i--; j--; }
      else if (p === 1) { ops.push({ s: a[i - 1], t: null, type: 'del' }); i--; }
      else { ops.push({ s: null, t: b[j - 1], type: 'ins' }); j--; }
    } else if (i > 0) { ops.push({ s: a[i - 1], t: null, type: 'del' }); i--; }
    else { ops.push({ s: null, t: b[j - 1], type: 'ins' }); j--; }
  }
  ops.reverse();
  return ops;
}

// ── 2026-11-12：LCS 锚点补漏（先修字、再断句）──
// NW 是全局对齐，遇到大段重说／多说会整段滑位。实测 11-12 那条片子：
// 「眼睛都不敢闭死」之后连续 del，把文案的「实」错配到 wi 569 的「人」上，
// 而 wi 559「死」被判整词删除 → 保守保留原字，审核页和成片一路带错字。
// 这里用 LCS 找「一对一、两边都是汉字」的高置信单字替换（与
// export_final_subtitles.js 的 scriptFixes 同源规则），只补这类差异，不碰增删。
function lcsSingleCharFixes(asrText, scriptText) {
  const a = [...scriptText], text = [...asrText];   // a=文案，text=ASR
  const n = a.length, m = text.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const dpi = dp[i], dpi1 = dp[i + 1], ai = a[i];
    for (let j = m - 1; j >= 0; j--)
      dpi[j] = ai === text[j] ? dpi1[j + 1] + 1 : Math.max(dpi1[j], dpi[j + 1]);
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === text[j]) { ops.push(['=', i, j]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', i, j]); i++; }
    else { ops.push(['+', i, j]); j++; }
  }
  while (i < n) { ops.push(['-', i, j]); i++; }
  while (j < m) { ops.push(['+', i, j]); j++; }
  const cjk = ch => /[\u4e00-\u9fa5]/.test(ch || '');
  const fixes = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k][0] === '=') { k++; continue; }
    const group = [];
    while (k < ops.length && ops[k][0] !== '=') { group.push(ops[k]); k++; }
    const dels = group.filter(o => o[0] === '-'), ins = group.filter(o => o[0] === '+');
    if (dels.length === 1 && ins.length === 1) {
      const from = text[ins[0][2]], to = a[dels[0][1]];
      if (cjk(from) && cjk(to) && from !== to) fixes.push({ pos: ins[0][2], from, to });
    }
  }
  if (fixes.length > Math.max(6, Math.round(m * 0.05))) {
    console.warn(`⚠️ LCS 单字差异 ${fixes.length} 处 > 5%，判为口播与文案整体不同，放弃补漏`);
    return [];
  }
  return fixes;
}

// —— 取 ASR 文本 + 词索引映射（含 gap 位，索引与 data.json.words 完全一致）——
const words = JSON.parse(fs.readFileSync(wordsFile, 'utf8'));
const wordIdxOfChar = [];
let S = '';
words.forEach((w, wi) => {
  if (w.isGap) return;
  for (const ch of (w.text || '')) { S += ch; wordIdxOfChar.push(wi); }
});

const scriptData = JSON.parse(fs.readFileSync(scriptFile, 'utf8'));
const T = normalize(scriptData.script || '');
if (!T) { console.error('⚠️ 精确逐字稿为空，跳过。'); process.exit(0); }

// —— 对齐 + 按词归并 ——
const ops = alignNW(S, T);
const corr = {};   // wi -> 更正后文本
let sPos = 0, lastWi = -1;
for (const op of ops) {
  if (op.s !== null) {
    const wi = wordIdxOfChar[sPos++];
    lastWi = wi;
    if (op.t !== null) corr[wi] = (corr[wi] || '') + op.t; // match/sub：用正确字
    // del：ASR 多余字，丢弃（以文案为准）
  } else if (op.t !== null) {
    const wi = (lastWi >= 0) ? lastWi : (wordIdxOfChar[0] ?? 0);
    corr[wi] = (corr[wi] || '') + op.t; // ins：文案有而 ASR 漏读的字，挂到最近词
  }
}

// —— LCS 锚点补漏：把全局对齐漏掉的一对一单字差异写回对应词 ——
// 只在该词没被 NW 改成长度不等的文本时落地（如「没」→「没得」是漏字补充，别覆盖）。
// 按词重建字符数组，保证同词内多处修正也能累积，且不改时间戳。
const anchorFixes = lcsSingleCharFixes(S, T);
let anchorApplied = 0;
for (const f of anchorFixes) {
  const wi = wordIdxOfChar[f.pos];
  if (wi == null || !words[wi] || words[wi].isGap) continue;
  const orig = [...(words[wi].text || '')];
  const base = corr[wi];
  if (base !== undefined && [...base].length !== orig.length) continue;
  const chars = base !== undefined ? [...base] : orig;
  const first = wordIdxOfChar.indexOf(wi);
  const off = f.pos - first;
  if (off < 0 || off >= chars.length) continue;
  if (chars[off] === f.to) continue;
  chars[off] = f.to;
  corr[wi] = chars.join('');
  anchorApplied++;
}
if (anchorApplied) {
  console.log(`🔤 LCS 锚点补漏 ${anchorApplied} 处（全局对齐滑位漏掉的单字）：`
    + anchorFixes.slice(0, 8).map(f => `${f.from}→${f.to}`).join('、'));
}

// 注：曾试过反过来「撤销 NW 滑位误改」，实测会误伤合法更正
// （「啥样子」→「啥子样」的两字互换，LCS 会把其中一个字判为 match）。
// 滑位误配落在被删的重说段里时不影响字幕，宁可保留也不冒险回滚。

// —— 仅保留「与原文不同且非空」的更正 ——
const corrections = {};
const fixes = [];
const punctDropped = [];   // 2026-11-10：带标点的污染更正（拒绝写入）
const tooLongDropped = []; // 2026-11-10：疑似滑位的超长更正（拒绝写入）
const totalWords = words.filter(w => !w.isGap).length;
for (const wi of Object.keys(corr)) {
  const k = Number(wi);
  const original = (words[k] && words[k].text) || '';
  const corrected = corr[wi];
  if (!corrected) continue;            // 整词被删：保守保留原文本
  if (corrected === original) continue; // 无变化不写
  // 2026-11-10 护栏：更正结果只能是「说话的字」，不许带标点符号。
  // 标点进纠错表 = 对齐把文案标点错挂到词上（引号事故），必须挡在这里，
  // 否则字幕/识别稿会凭空多出引号，且被删句的字还会顺着漏进字幕。
  if (PUNCT_TEST.test(corrected)) { punctDropped.push({ wi: k, original, corrected }); continue; }
  // 同理护栏：一个词凭空多出 3 个字以上，多为对齐滑位（ins 挂错词），宁可不改
  if ([...corrected].length > [...original].length + 3) { tooLongDropped.push({ wi: k, original, corrected }); continue; }
  corrections[wi] = corrected;
  fixes.push({ wi: k, original, corrected });
}
const coverage = totalWords ? Number((Object.keys(corrections).length / totalWords).toFixed(3)) : 0;

// 2026-11-10：被护栏挡下的更正必须喊出来（静默丢弃会让字幕悄悄少字/串位没人发现）
if (punctDropped.length || tooLongDropped.length) {
  console.warn(`⚠️ 拒绝写入 ${punctDropped.length + tooLongDropped.length} 处可疑更正（不对齐到具体字，不上字幕）：`);
  for (const d of punctDropped.slice(0, 8)) console.warn(`   [${d.wi}] ${JSON.stringify(d.original)} → ${JSON.stringify(d.corrected)}（含标点）`);
  for (const d of tooLongDropped.slice(0, 8)) console.warn(`   [${d.wi}] ${JSON.stringify(d.original)} → ${JSON.stringify(d.corrected)}（超长，疑似滑位）`);
}

if (dryRun) {
  console.log('[dry-run] 精确逐字稿 ' + T.length + ' 字 / 识别稿 ' + S.length + ' 字');
  console.log('[dry-run] 更正词数: ' + fixes.length + ' / ' + totalWords + '（覆盖度 ' + (coverage * 100).toFixed(0) + '%）');
  fixes.slice(0, 25).forEach(f => console.log(`  [${f.wi}] ${f.original}  →  ${f.corrected}`));
  if (fixes.length > 25) console.log(`  … 其余 ${fixes.length - 25} 处`);
  process.exit(0);
}

const result = {
  matched: true,
  record_id: scriptData.record_id,
  coverage,
  corrections,
  fixes,
  anchorApplied,   // LCS 锚点补漏落地数（2026-11-12：全局对齐滑位漏掉的单字）
  dropped: { punct: punctDropped, tooLong: tooLongDropped }
};
fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
console.log('✅ 已生成词级更正映射 → ' + outFile);
console.log('   更正词数: ' + fixes.length + ' / ' + totalWords + '（覆盖度 ' + (coverage * 100).toFixed(0) + '%）');
if (fixes.length) console.log('   示例: ' + fixes.slice(0, 5).map(f => `${f.original}→${f.corrected}`).join('  '));
