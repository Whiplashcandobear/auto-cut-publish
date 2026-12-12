#!/usr/bin/env node
/**
 * diff_script_asr.js —— 文案逐字稿 vs 语音识别稿 的差异清单
 *
 * 为什么存在（2026-11-03）：
 *   有文案时（飞书表匹配 / 本地文件夹兜底），用户的"文案"就是标准答案。识别稿里凡是文案里**没有**的内容，
 *   就是判口误/重说的最硬信号：
 *     - 「这些年这些年」         → 文案里只有一个「这些年」
 *     - 「我跟你讲我跟你说」     → 文案里只有「我跟你说」（这类不完全相同的重说，
 *                                精确子串匹配永远抓不到，只有跟文案比才看得见）
 *   以前这一步完全靠 Agent 通读识别稿凭感觉判断，实测会漏（2026-11-02 那条漏两处）。
 *   本脚本把候选**确定性地列出来**，Agent 只负责逐条判定删/留，不再靠"有没有想起来"。
 *
 * 边界：
 *   - 只产候选，不删词。删留仍由 Agent 按 references/boundary.md 判定。
 *   - 文案缺失时直接报错退出（不假装跑过）——降级成 ASR-only 必须由调用方显式决定。
 *   - 增字（「别个跟你讲到哪儿」比文案多一个「跟你」）也会列出来，这类通常不剪，
 *     由 Agent 判断，脚本不预设立场。
 *
 * 用法:
 *   node diff_script_asr.js <工作区>            # 工作区 = .../<时间戳>_<视频名>/剪口播
 *   node diff_script_asr.js <工作区> --json     # 只输出 JSON
 *   node diff_script_asr.js <工作区> --min-len 2   # 只报 ≥2 字的差异（默认 2）
 *
 * 产出: 2_分析/文案差异.json
 * 退出码: 0 有差异清单（含 0 条）· 2 缺文案逐字稿 · 3 输入不完整
 */

'use strict';

const fs = require('fs');
const path = require('path');

function readJSON(p, fb) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fb; }
}

/** 归一化：去掉空白/标点/<br>，只留字与数字（比对用，不改动原文） */
function normalize(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, '')
    .replace(/[\s\u3000，。、！？；：,.!?;:…—－\-"'“”‘’（）()《》〈〉【】\[\]　]/g, '');
}

/** LCS 差异（字符级）。返回 opcodes: [type, i, j] · type ∈ equal|ins|del */
function lcsDiff(a, b) {
  const n = a.length, m = b.length, w = m + 1;
  const dp = new Int32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * w, next = (i + 1) * w;
    for (let j = m - 1; j >= 0; j--) {
      dp[row + j] = a[i] === b[j]
        ? dp[next + j + 1] + 1
        : Math.max(dp[next + j], dp[row + j + 1]);
    }
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push(['equal', i, j]); i++; j++; }
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { ops.push(['del', i, j]); i++; }
    else { ops.push(['ins', i, j]); j++; }
  }
  while (i < n) { ops.push(['del', i, j]); i++; }
  while (j < m) { ops.push(['ins', i, j]); j++; }
  return ops;
}

function main() {
  const argv = process.argv.slice(2);
  const jsonOnly = argv.includes('--json');
  const minLenArg = argv.indexOf('--min-len');
  const MIN_LEN = minLenArg >= 0 ? (parseInt(argv[minLenArg + 1], 10) || 2) : 2;
  const ws = argv.find((a, i) => !a.startsWith('--') && !(minLenArg >= 0 && i === minLenArg + 1));

  if (!ws) {
    console.error('用法: node diff_script_asr.js <工作区> [--json] [--min-len N]');
    process.exit(3);
  }
  const dir = (function resolve(p) {
    if (fs.existsSync(path.join(p, '1_转录'))) return p;
    if (fs.existsSync(path.join(p, '剪口播', '1_转录'))) return path.join(p, '剪口播');
    return p;
  })(ws);

  const wordsFile = path.join(dir, '1_转录', 'subtitles_words.json');
  const scriptFile = path.join(dir, '1_转录', 'feishu_script.json');
  if (!fs.existsSync(wordsFile)) {
    console.error(`❌ 找不到 ${wordsFile}（工作区不对，或还没跑 analysis）`);
    process.exit(3);
  }
  if (!fs.existsSync(scriptFile)) {
    console.error('❌ 没有 1_转录/feishu_script.json —— 本条没有文案逐字稿，无法做比对。');
    console.error('   先跑：node pipeline/feishu/match_feishu_script.js <工作区>');
    console.error('   若确实没有文案，请显式走 ASR-only，不要把这一步当成"跑过了"。');
    process.exit(2);
  }

  let words = readJSON(wordsFile, []);
  if (words && !Array.isArray(words) && Array.isArray(words.words)) words = words.words;
  const scriptRaw = readJSON(scriptFile, {}) || {};
  const scriptText = normalize(scriptRaw.script || scriptRaw.text || '');

  // 识别稿：去 gap/空词，同时记 char→word 映射
  // ⚠️ speech_errors.delete_idx 用的是【原始数组下标】（含 gap 词），
  //    所以这里必须同时记下每个词在原始数组里的位置，否则「已判删」会对错行。
  const wsRaw = Array.isArray(words) ? words : [];
  const ws2 = [], origIdx = [];
  wsRaw.forEach((w, i) => {
    if (w && w.text && !w.isGap) { ws2.push(w); origIdx.push(i); }
  });
  let transcript = '';
  const charToWord = [];
  ws2.forEach((w, k) => {
    const t = String(w.text);
    for (let c = 0; c < t.length; c++) charToWord.push(k);
    transcript += t;
  });

  const ops = lcsDiff(scriptText, transcript);

  // 把连续的非 equal 段落合成一个差异块（取识别稿那一侧的字）
  const items = [];
  let block = null;
  const flush = () => {
    if (!block) return;
    if (block.chars.join('').trim().length >= MIN_LEN && block.words.length) {
      const first = ws2[block.words[0]], last = ws2[block.words[block.words.length - 1]];
      items.push({
        start: +first.start.toFixed(2),
        end: +last.end.toFixed(2),
        text: block.chars.join(''),
        chars: block.chars.join('').length,
        wordFrom: origIdx[block.words[0]],
        wordTo: origIdx[block.words[block.words.length - 1]],
      });
    }
    block = null;
  };
  for (const [type, si, tj] of ops) {
    if (type === 'equal') { flush(); continue; }
    if (!block) block = { chars: [], words: [] };
    if (type === 'ins') {
      block.chars.push(transcript[tj]);
      const wi = charToWord[tj];
      if (wi != null && block.words[block.words.length - 1] !== wi) block.words.push(wi);
    }
  }
  flush();

  // 已经判过删除的（speech_errors.delete_idx）标一下，Agent 不用重复核
  const errs = readJSON(path.join(dir, '2_分析', 'speech_errors.json'), {}) || {};
  const delIdx = new Set((errs.delete_idx || []).map(Number));
  items.forEach((it, i) => {
    it.id = i + 1;
    it.alreadyDeleted = delIdx.has(it.wordFrom) || delIdx.has(it.wordTo);
  });

  const coverage = transcript.length ? +(1 - (items.reduce((s, x) => s + x.chars, 0) / transcript.length)).toFixed(4) : null;
  const result = {
    generatedAt: new Date().toISOString(),
    workspace: dir,
    recordId: scriptRaw.record_id || null,
    recordScore: scriptRaw.score || scriptRaw.matchScore || null,
    scriptChars: scriptText.length,
    transcriptChars: transcript.length,
    textAgreement: coverage,          // 识别稿有多大比例跟文案一致（不含标点）
    minLen: MIN_LEN,
    total: items.length,
    pending: items.filter(x => !x.alreadyDeleted).length,
    items,
  };

  const outFile = path.join(dir, '2_分析', '文案差异.json');
  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
  } catch (e) {
    console.error('⚠️ 写 2_分析/文案差异.json 失败：' + e.message);
  }

  if (jsonOnly) { console.log(JSON.stringify(result, null, 2)); return; }

  console.log(`▶ 文案 vs 识别稿：文案 ${scriptText.length} 字 / 识别稿 ${transcript.length} 字，一致度 ${(coverage * 100).toFixed(1)}%`);
  console.log(`▶ 识别稿中「文案里没有」的片段：${items.length} 处（其中 ${result.pending} 处尚未判定删除）\n`);
  items.forEach(it => {
    const flag = it.alreadyDeleted ? '已判删' : '❗待判定';
    console.log(`  ${String(it.id).padStart(2)}. [${flag}] ${it.start.toFixed(2)}-${it.end.toFixed(2)}s (${it.chars}字) 「${it.text}」`);
  });
  console.log(`\n→ 已写 ${outFile}`);
  console.log('  逐条判定：重说/口误 → 加进 speech_errors.delete_idx；语气词/必要增补 → 保留（在 decisions.json 记一句理由）');
}

main();
