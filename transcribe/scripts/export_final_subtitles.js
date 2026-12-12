#!/usr/bin/env node
/**
 * export_final_subtitles.js —— 最终字幕导出（headless，步骤 5.7）
 *
 * 职责（架构约定：分行/剪切计算是 AI剪口播 skill 的职责，草稿生成端只消费成品）：
 *   产出【基于飞书原文案 + 已分行 + skill computeFinalKeeps 成片时间线】的最终字幕，
 *   落盘 3_审核/subtitles_final.srt + subtitles_final.json（含 keeps 供草稿端直接消费）。
 *
 * 断句输入（2026-10-12 用户定版）：**飞书原文案本体**（唯一真相源），不是识别稿——
 *   实现为「字符级对齐」：文案每个字（LCS）对齐到识别稿词（应用词级更正映射后的字流），
 *   断句切在用户自己写的标点处（，。！？；、= 语义断点），字幕文本=原文案逐字去标点，
 *   时间轴=对齐词的 computeFinalKeeps 映射。识别稿只用于：①匹配飞书记录 ②字符对齐基准。
 *   长度溢出（>maxLen）的无标点长段才按词界（breakSegment）兜底切分。
 *   剪切时间线：finalKeeps = ComputeKeeps.computeFinalKeeps(词删除区间, silence_periods, duration)
 *   （silence_periods.json 由 generate_review.js 预计算——模式A 同款吸附/喘气/内部二次切）。
 *
 * 用法:
 *   node export_final_subtitles.js <剪口播工作区> [--video <源视频>] [--max-len 16]
 *                                  [--breaks-override <页面断句定版.json>]
 * 环境变量:
 *   KOUBO_SUB_BASIS=review  文本基准切到「审核页定版文本」（打包审核包与回灌出片都用它）
 * 输出:
 *   <ws>/3_审核/subtitles_final.srt / subtitles_final.json
 *   {duration, keeps, delete_words, lineMethod, script_source, subBasis, lineBreakSource,
 *    cues:[{start,end,text,wordIdxs}]}  （秒）
 *
 * 2026-11-11 分行前置改造：cues 带 wordIdxs（words.json 原词下标），审核页据此按行预览、
 * 删词改字实时更新；用户手动合并/拆分后的断点由 apply_review.js 写成
 * 3_审核/页面断句定版.json（或 --breaks-override 指定），本脚本在 review 基准下优先按它分行。
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const { breakSegment, mapToTimeline } = require('./lib/subtitles');
const ComputeKeeps = require('./lib/compute_keeps');

// ── 参数解析 ──
const args = process.argv.slice(2);
const ws = args[0];
if (!ws || !fs.existsSync(path.join(ws, '1_转录', 'subtitles_words.json'))) {
  console.error('用法: node export_final_subtitles.js <剪口播工作区> [--video <源视频>] [--max-len 16]');
  process.exit(1);
}
let maxLen = 16;
let devMinLen = 8;
for (let i = 1; i < args.length; i++) {
  if (args[i] === '--max-len') maxLen = parseInt(args[++i], 10) || 16;
  if (args[i] === '--dev-min-len') devMinLen = parseInt(args[++i], 10) || 8;
}

const readJSON = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };
const reviewWords = readJSON(path.join(ws, '1_转录', 'subtitles_words.json')) || [];
const corrObj = readJSON(path.join(ws, '1_转录', 'script_corrections.json'));
const corrections = (corrObj && corrObj.corrections) || {};
const autoSelected = readJSON(path.join(ws, '2_分析', 'auto_selected.json')) || [];
const errs = readJSON(path.join(ws, '2_分析', 'speech_errors.json'));
const silencePeriods = readJSON(path.join(ws, '3_审核', 'silence_periods.json')) || [];
const scriptObj = readJSON(path.join(ws, '1_转录', 'feishu_script.json'));
// 文案来源：飞书「文案」列 / 本地文件夹兜底（2026-11-19）
const scriptOrigin = scriptObj && scriptObj.source === 'local' ? '本地文案' : '飞书文案';
const scriptText = (scriptObj && typeof scriptObj.script === 'string' && scriptObj.script.trim())
  ? scriptObj.script : null;

// ── 断句/文本基准（2026-11-11 改口径）──
// 2026-11-10 旧定调「断句是出片流程的活、审核页不管」已作废：**分行断句前置到审核页**，
// 用户在手机上要能看见成片字幕怎么换行，还能手动合并/拆分行。
// 因此文本唯一真相源 = 「审核页定版文本」= 词表 + 她的错别字修正 + 当前保留段，
// 而不是飞书文案（文案和她说的话本来就有 2~3% 字差，拿文案做基准必然与页面所见不一致）。
// auto（默认，兼容老链路）：有文案走文案；review：以审核页定版文本为准。
//   · 打包审核包时 build_review_bundle.js 会强制用 review 基准重导一次，让下发的 cues 就是页面所见的分行；
//   · 回灌出片时 apply_review.js 把页面定版断点写成 3_审核/页面断句定版.json，本脚本优先按它分行，
//     不再自由重算——否则用户审过的换行会在出片时被改掉。
//   · 没有页面定版文件（老流程 / 群里直接说出片）时退回 Agent 语义组 + 文案标点投影。
const SUB_BASIS = String(process.env.KOUBO_SUB_BASIS || 'auto').toLowerCase();
const BREAKS_OVERRIDE_ARG = (() => {
  const k = process.argv.indexOf('--breaks-override');
  return k > 0 && process.argv[k + 1] ? process.argv[k + 1] : null;
})();
const PAGE_BREAKS_FILE = BREAKS_OVERRIDE_ARG || path.join(ws, '3_审核', '页面断句定版.json');
const readPageBreaks = () => {
  if (SUB_BASIS !== 'review') return null;
  const j = readJSON(PAGE_BREAKS_FILE);
  const raw = Array.isArray(j) ? j : (j && j.lines);
  if (!Array.isArray(raw) || !raw.length) return null;
  const clean = raw.map(row => {
    const arr = Array.isArray(row) ? row
      : (row && Array.isArray(row.wordIdxs) ? row.wordIdxs : []);
    return arr.filter(Number.isInteger);
  }).filter(arr => arr.length);
  if (!clean.length) return null;
  return { lines: clean, jobId: (!Array.isArray(j) && j && j.jobId) || null };
};
let lineBreakSource = null;   // 'page' | 'agent' | 'punct' | 'asr'，落盘供 QC/汇报追溯

// ── 词删除集：口癖词 + 整句删除词（auto_selected 中的 isGap 是气口，
//    气口交给 computeFinalKeeps 的「内部静音二次切割+吸附」处理，这里不整段删）──
// 2026-10-30 修复：auto_selected 全是 ASR gap 下标（气口），之前无脑并入 deletedIdx，
//    导致连读过渡音里的假静音 gap（如"吓自"之间 43.08-43.28，RMS -20dB 非静音）
//    被整段剪掉、切掉弱读字"自"的声母。现在过滤掉 gap——真静音由 silence_periods
//    走 computeFinalKeeps 第3步内部切割；假静音（连读/轻声起音）自然保留。
const deletedIdx = new Set();
[...(Array.isArray(autoSelected) ? autoSelected : []), ...((errs && errs.delete_idx) || [])].forEach(i => {
  const w = reviewWords[Number(i)];
  if (w && !w.isGap) deletedIdx.add(Number(i));
});

// ── 视频时长（3_审核/audio.mp3 优先，其次 --video）──
let duration = 0;
{
  const audio = path.join(ws, '3_审核', 'audio.mp3');
  let src = fs.existsSync(audio) ? audio : null;
  if (!src) {
    const vi = process.argv.indexOf('--video');
    if (vi > 0 && process.argv[vi + 1]) src = process.argv[vi + 1];
  }
  if (src) {
    try {
      duration = parseFloat(execSync(
        `ffprobe -v error -show_entries format=duration -of csv=p=0 ${JSON.stringify(src)}`,
        { encoding: 'utf8' }).trim());
    } catch (e) { /* 兜底 */ }
  }
}
if (!duration) {
  duration = Math.max(...reviewWords.filter(w => !w.isGap).map(w => w.end)) + 1;
  console.warn(`⚠️ 未取得媒体时长，用词表末尾估算 ${duration.toFixed(1)}s`);
}

// ── 词删除区间：删除词按连续 run 分组（桥接句间 gap 静音），每 run 一个整区间 ──
// 逐词区间会在词间缝隙长出 0.1-0.3s 的 keep 小岛（含残音）——实测 f71 视频 41.1s 处两段多余碎片
const wordDeleteList = [];
{
  let runStart = -1, runEnd = -1;
  const flush = () => {
    if (runStart >= 0) {
      wordDeleteList.push({ start: reviewWords[runStart].start, end: reviewWords[runEnd].end });
      runStart = runEnd = -1;
    }
  };
  for (let i = 0; i < reviewWords.length; i++) {
    const w = reviewWords[i];
    if (deletedIdx.has(i)) { if (runStart < 0) runStart = i; runEnd = i; }
    else if (runStart >= 0 && w.isGap) runEnd = i;   // 未标记的 gap 桥接：两侧删除词之间的静音随删
    else flush();
  }
  flush();
}
// 完全落在词删除区间内的词，字幕同步剔除
for (let i = 0; i < reviewWords.length; i++) {
  const w = reviewWords[i];
  if (w.isGap || !w.text || deletedIdx.has(i)) continue;
  if (wordDeleteList.some(d => w.start >= d.start && w.end <= d.end)) deletedIdx.add(i);
}

// ── finalKeeps：skill computeFinalKeeps（吸附+喘气+内部二次切，模式A 同款）──
if (!silencePeriods.length) {
  console.warn('⚠️ 缺少 3_审核/silence_periods.json（应由 generate_review.js 预计算）——保留段内部气口将不会被切');
}
// words 护栏必须传：没有它，保留段边界吸附会跨过未删除的轻读字（实测 55cd「十」被吞——
// 保留段 [68.81,69.17] 首尾被吸到相邻两个删除段的静音上，段长倒挂被丢弃）
// 2026-10-23：--keeps-override 时跳过重算，直接用 review_boundaries 修正后的
// subtitles_final.json keeps（边界审查在草稿端修正 keeps 并写回 JSON，若不用它重算 cues，
// 字幕时间与草稿音频段基准不一致——实测 keeps[10].end 40.360→40.240 修正 0.12s，
// 导致「下午四五点才松口气」字幕比音频晚 0.12s）。
// 2026-10-24：保留静音衔接开关——SILENCE_PAD 环境变量（秒）覆盖 compute_keeps 的
// padFrames（默认 0.2：每句首尾各保留约 0.2s 静音，衔接自然；0 = 直接切在静音边界）。
const silencePad = process.env.SILENCE_PAD != null ? parseFloat(process.env.SILENCE_PAD) : undefined;
const overrideKeeps = process.argv.includes('--keeps-override');
// 实测语音段（ffmpeg silencedetect，自适应阈值）：既给 compute_keeps 吸附删除段边界，
// 也用于字幕入点校准（2026-11-07）——两条链路必须用同一份实测语音基准。
// override 回灌同样要算，否则手机审核定稿的 keeps 无法把 ASR 假戳入点拉回真实起音。
let speechSegments = null;
let speechThreshold = null;
try {
  const SD = require('./lib/speech_detect.js');
  const det = SD.detectSpeechSegments(path.join(ws, '1_转录', 'audio.mp3'), silencePeriods, duration);
  if (det) {
    speechSegments = det.speechSegments;
    speechThreshold = det.threshold;
    if (!overrideKeeps) console.log(`🎙️ 实测语音段 ${speechSegments.length} 个（自适应阈值 ${det.threshold}dB，与 silence_periods 静音总量校准）`);
  }
} catch (e) { console.warn('⚠️ silencedetect 失败，退回 silence_periods 推导:', e.message); }
// ── 2026-11-18 修复：删除段边缘静音残留 ──
// 现象：删除重说首遍后，首遍开头前的停顿（gap 静音）作为 keep 的边缘静音整段保留
//（compute_keeps 内部二次切只管 keep 严格内部，贴边不切），成片出现 0.7-1.7s 死气口。
// 实测案例：「人就越没得劲儿」→[0.92s]→「心头顺了」（2026-11-18 用户反馈）。
// 修法：把删除 run 的边界回吸到实测语音段边界，各留 SILENCE_PAD（默认 0.2s）喘气余量。
// 只向 silencedetect 实测静音内扩展、绝不覆盖语音段，因此不会切进任何字；
// 只影响删除区间构造，不动 compute_keeps 算法（边缘吸附护栏红线不涉）。
if (speechSegments && speechSegments.length && !overrideKeeps) {
  const PAD = (process.env.SILENCE_PAD != null && !isNaN(parseFloat(process.env.SILENCE_PAD))) ? parseFloat(process.env.SILENCE_PAD) : 0.2;
  // <0.15s 的碎片「语音段」多为气口呼吸/唇音 tick（实测 191.04-191.11 一个 0.07s 杂音
  // 挡住整段 1.4s 静音回吸），边界判定时忽略；真正的字最短也有 0.15s+。
  const realSpeech = speechSegments.filter(sg => (sg.end - sg.start) >= 0.15);
  let snappedN = 0;
  for (const run of wordDeleteList) {
    let prevSpeechEnd = null, nextSpeechStart = null;
    for (const sg of realSpeech) {
      if (sg.end <= run.start + 1e-3 && (prevSpeechEnd === null || sg.end > prevSpeechEnd)) prevSpeechEnd = sg.end;
      if (sg.start >= run.end - 1e-3 && (nextSpeechStart === null || sg.start < nextSpeechStart)) nextSpeechStart = sg.start;
    }
    if (prevSpeechEnd !== null) {
      const target = prevSpeechEnd + PAD;
      if (run.start - target > 0.05) { run.start = target; snappedN++; }
    }
    if (nextSpeechStart !== null) {
      const target = nextSpeechStart - PAD;
      if (target - run.end > 0.05) { run.end = target; snappedN++; }
    }
  }
  if (snappedN) console.log(`✂️ 删除段边缘回吸: ${snappedN} 处边界吸附到实测语音段（各留 ${PAD}s 喘气余量，消除死气口）`);
}
let finalKeeps;
if (overrideKeeps) {
  const prev = JSON.parse(fs.readFileSync(path.join(ws, '3_审核/subtitles_final.json'), 'utf8'));
  finalKeeps = prev.keeps;
  console.log(`♻️ 使用 review_boundaries 修正后的 keeps（${finalKeeps.length} 段）重算字幕时间轴`);
} else {
  finalKeeps = ComputeKeeps.computeFinalKeeps(wordDeleteList, silencePeriods, duration, { words: reviewWords, deletedWordIdx: [...deletedIdx], speechSegments, ...(silencePad !== undefined ? { padFrames: silencePad } : {}) });
  if (silencePad !== undefined) console.log(`🎚️ 静音衔接余量 SILENCE_PAD=${silencePad}s（每句首尾各保留）`);
}
const keptTotal = finalKeeps.reduce((a, k) => a + (k.end - k.start), 0);
if (!overrideKeeps) console.log(`⏱️ finalKeeps: ${finalKeeps.length} 段，成片 ${keptTotal.toFixed(1)}s（词删除 ${wordDeleteList.length} 项 + 静音吸附/二次切）`);

// ── 对齐基准：保留词 → 字流（应用飞书更正映射，剔除删除词，词带源时间）──
const keptWords = [];
reviewWords.forEach((w, i) => {
  if (w.isGap || deletedIdx.has(i) || !w.text) return;
  const t = (corrections[i] !== undefined) ? corrections[i] : w.text;
  // srcIdx = 原词表下标：2026-11-11 分行前置改造，cues 要把每行绑定回 words.json 的词，
  // 审核页才能按行预览、删词/改字后实时更新，并把页面定版断点回灌给出片端。
  if (t) keptWords.push({ text: t, start: w.start, end: w.end, srcIdx: i });
});
// ── 语音等价归一化（2026-10-13 修复「百分百」被剪根因）──
// ASR 常把中文口语「百分百」识别成符号「100%」，纯字符 LCS 匹配不上 → 词不被字幕消费 → 音频段被剪。
// 比对前把识别稿/文案两侧归一化到「读音等价」层：数字→中文、％→%、100%→百分百。
// 仅用于对齐比对；字幕文本仍用文案原字，时间轴仍用原词（wi 不变）。
const CN_DIGITS = ['零','一','二','三','四','五','六','七','八','九'];
function cnNum(n) {
  if (n === 0) return '零';
  if (n < 10) return CN_DIGITS[n];
  if (n < 100) { const a = Math.floor(n / 10), b = n % 10; return (a === 1 ? '' : CN_DIGITS[a]) + '十' + (b ? CN_DIGITS[b] : ''); }
  if (n < 1000) { const a = Math.floor(n / 100), r = n % 100; return CN_DIGITS[a] + '百' + (r ? (r < 10 ? '零' + CN_DIGITS[r] : cnNum(r)) : ''); }
  if (n < 10000) { const a = Math.floor(n / 1000), r = n % 1000; return CN_DIGITS[a] + '千' + (r ? (r < 100 ? '零' + cnNum(r) : cnNum(r)) : ''); }
  return String(n);
}
function normText(s) {
  let t = s.replace(/％/g, '%');                 // 全角→半角
  t = t.replace(/100%/g, '百分百');              // 口语特例（100% 读作「百分百」）
  t = t.replace(/[0-9]+/g, m => cnNum(parseInt(m, 10))); // 其余数字串→中文读数
  return t;
}
/**
 * 文案侧归一化并保留「回指原文下标」（2026-11-28）
 *
 * 为什么需要回指：字幕文本必须是用户写的原字（「2012」就该显示成数字，不是「二千零十二」），
 * 但比对又必须用读音等价串（「2012」↔ 识别稿「二 千 零 十 二」）。所以两套串并存：
 * 比对走归一化串，出字走原串；src/srcLen 就是归一化字符回到原串下标的桥。
 */
function normTextMap(s) {
  const src = [...String(s || '')];
  const out = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/[0-9]/.test(ch)) {
      let j = i, digits = '';
      while (j < src.length && /[0-9]/.test(src[j])) { digits += src[j]; j++; }
      const read = cnNum(parseInt(digits, 10));
      for (const c of read) out.push({ ch: c, src: i, srcLen: j - i });
      i = j;
      continue;
    }
    out.push({ ch: ch === '％' ? '%' : ch, src: i, srcLen: 1 });
    i++;
  }
  return out;
}

// 标点字符集（词流/文案两侧共用；须与 apply_review.js 的 PUNCT_ALL、validate_decisions.js 的 PUNCT 一致）
const PUNCT_RE = /[\s，。、！？；：,.!?;:…—·“”‘’"'（）()《》〈〉【】\[\]〔〕～~「」『』]/;

// ── 识别稿字流：数字先「整串合并」再读数（2026-11-28 修复年份/年龄丢字）──
// 根因：ASR 把「2012」拆成单字词（2/0/1/2），逐字 normText 会把每个字单独读成「二/零/一/二」，
//       丢掉「千」「十」这类量级连接字 → 文案归一成「二千零十二」后对不上，
//       成片字幕变成「我21年」、文案「千」「十」被报未对齐（本次实测）。
// 修法：连续纯数字词先拼回整数再整体读数；runEnd 记录整串末词，出词集时整串一起消费。
const keptChars = [];   // [{ch, wi, runEnd}]（wi=keptWords 下标；runEnd=数字串末词下标）
const digitRunEnd = new Map();   // 数字串首词下标 → 末词下标
{
  let wi = 0;
  while (wi < keptWords.length) {
    const t = String(keptWords[wi].text || '');
    if (/^[0-9]+$/.test(t)) {
      let j = wi, digits = '';
      while (j < keptWords.length && /^[0-9]+$/.test(String(keptWords[j].text || ''))) { digits += keptWords[j].text; j++; }
      for (const ch of cnNum(parseInt(digits, 10))) keptChars.push({ ch, wi, runEnd: j - 1 });
      digitRunEnd.set(wi, j - 1);
      wi = j;
      continue;
    }
    for (const ch of normText(t)) {
      if (PUNCT_RE.test(ch)) continue;
      keptChars.push({ ch, wi, runEnd: wi });
    }
    wi++;
  }
}

// 2026-11-11：补齐直角引号「」『』、书名/括号《》〈〉【】〔〕、波浪号～。
// 原来漏了「」，实测一条 987 字的文案只因为 4 个「」就对不上 → Agent 150 行语义断句
// 被判「逐字校验失败」整份弃用，回退成 148 条平均 6.7 字的标点切分。
// 这份字符集必须与 apply_review.js 的 PUNCT_ALL / validate_decisions.js 的 PUNCT 保持一致。
// （2026-11-28 上移到字流构造之前：词流与文案两处都要用它过滤，声明必须先于使用。）

/**
 * LCS 位置映射：a 的每个字符下标 → b 的近似位置（-1 = 没对上）。
 * 路径 B 的 buildReviewLines 与路径 A 的 Agent 断句投影共用（2026-11-11 提取）。
 * 注意：map[i] 是「a 第 i 个字符在 b 里的位置」，做断点时直接取 map[at]，不要再 +1。
 */
function lcsMap(a, b) {
  const n = a.length, m = b.length;
  if (!n || !m || n * m > 4e6) return { map: new Array(n).fill(-1), hit: 0 };
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const dpi = dp[i], dpi1 = dp[i + 1], ai = a[i];
    for (let j = m - 1; j >= 0; j--) {
      dpi[j] = ai === b[j] ? dpi1[j + 1] + 1 : Math.max(dpi1[j], dpi[j + 1]);
    }
  }
  const map = new Array(n).fill(-1);
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { map[i] = j; i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return { map, hit: map.filter(x => x >= 0).length };
}

/**
 * 字符级对齐：文案原字（经读音等价归一化）↔ 保留字流（2026-11-28 重写）
 *
 * 与旧版的两处关键差别：
 *   ① 回指原字：归一化只用于比对，origWi 记录「文案第几个原字 → 哪个词」，
 *      出字幕时用原字（「2012」显示数字），读法串（「二千零十二」）只参与匹配。
 *   ② 等长替换按位置绑定：缺口两侧「文案 n 字 ↔ 识别稿 n 字」= 同一位置 ASR 认错字
 *      （轻省↔清醒、到↔在 这类），不是「没对上」。旧版直接判未对齐并把文案字从字幕剔除，
 *      成片就少了字（本次 4 处手动修字幕的根因之一）。
 *
 * 返回 { matched, coverage, hit, total, exact, origWi, consumedWords, missedScriptRuns }
 *   origWi[原字下标] = 对齐到的 keptWords 下标（-1 = 该字没有对应音频词）
 *   consumedWords[wi] = 该 ASR 词是否被文案消费（false = 说出口但文案没有 → 真实发挥/口误）
 */
function alignScriptToWords(script) {
  const origChars = [...String(script || '')];
  const normAll = normTextMap(script).filter(x => !PUNCT_RE.test(x.ch));
  const sChars = normAll.map(x => x.ch);
  const srcOf = normAll.map(x => x.src);
  const tChars = keptChars.map(x => x.ch);
  const n = sChars.length, m = tChars.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = sChars[i] === tChars[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const matched = new Array(n).fill(-1);   // 归一化文案下标 → keptChars 下标
  const consumed = new Set();              // 被消费的 keptChars 下标
  const missedScript = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (sChars[i] === tChars[j]) { matched[i] = j; consumed.add(j); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { missedScript.push(i); i++; }
    else j++;
  }

  // ── 等长替换按位置绑定 ──
  // 只在「缺口两侧字数相等」时才认（1:1、2:2…）：文案是正字来源，ASR 只是时间轴来源。
  {
    let pi = -1, pj = -1;
    let substitutes = 0;
    for (let k = 0; k <= n; k++) {
      const isMatch = (k < n && matched[k] >= 0);
      if (k < n && !isMatch) continue;
      const ci = k < n ? k : n;
      const cj = k < n ? matched[k] : m;
      const gapI = ci - pi - 1, gapJ = cj - pj - 1;
      if (gapI > 0 && gapI === gapJ) {
        for (let q = 0; q < gapI; q++) { matched[pi + 1 + q] = pj + 1 + q; consumed.add(pj + 1 + q); substitutes++; }
      }
      if (k < n) { pi = k; pj = matched[k]; }
    }
    if (substitutes) console.log(`🔗 同位置字差按文案绑定: ${substitutes} 字（ASR 认错字，字幕用文案正字）`);
  }

  // ── 原字回指 ──
  // 数字串共用同一个 src（「2012」4 个原字 ↔ 读数串 5 个字），任一读数字对上即整串有音频；
  // origRunEnd 同步记录该串末词，出词集时整串一起消费。
  // 注意：整串必须每个原字都标锚（只标首字会让「0/1/2」被误报成「未对齐」、被算成借时间）。
  const origWi = new Array(origChars.length).fill(-1);
  const origRunEnd = new Array(origChars.length).fill(-1);
  for (let k = 0; k < n; k++) {
    if (matched[k] < 0) continue;
    const src = srcOf[k];
    const kc = keptChars[matched[k]];
    const len = (normAll[k].srcLen || 1);
    for (let q = src; q < Math.min(src + len, origChars.length); q++) {
      if (origWi[q] < 0) origWi[q] = kc.wi;
      if (origRunEnd[q] < 0) origRunEnd[q] = kc.runEnd;
    }
  }

  // 词级消费标记（数字串整串都算消费，否则整串数字会被判成「说出口但文案没有」）
  const consumedWi = new Set();
  for (const jj of consumed) {
    const kc = keptChars[jj];
    for (let q = kc.wi; q <= (kc.runEnd == null ? kc.wi : kc.runEnd); q++) consumedWi.add(q);
  }
  const consumedWords = keptWords.map((_, wi) => consumedWi.has(wi));

  // 未对齐文案字：按原字口径统计（不再用归一化串，避免「二千零十二」5 字 vs「2012」4 字虚报）
  const contentIdx = [];
  for (let k = 0; k < origChars.length; k++) if (!PUNCT_RE.test(origChars[k])) contentIdx.push(k);
  const hit = contentIdx.filter(k => origWi[k] >= 0).length;
  const total = contentIdx.length;
  const missedScriptRuns = [];
  {
    let cur = '';
    for (const k of contentIdx) {
      if (origWi[k] >= 0) { if (cur) { missedScriptRuns.push(cur); cur = ''; } }
      else cur += origChars[k];
    }
    if (cur) missedScriptRuns.push(cur);
  }
  return {
    matched, origChars, origWi, origRunEnd, contentIdx,
    coverage: total ? hit / total : 0, hit, total,
    consumedWords, missedScriptRuns,
  };
}

/**
 * 偏差检测：未被文案消费的连续 ASR 词 → 「说出口但文案没有」的片段。
 * 返回 [{text, start, end}]（词对象数组，时间轴映射用）——合并间隔 ≤0.8s 的相邻词。
 */
function detectSpokenExtra(consumedWords) {
  const runs = [];
  let cur = [];
  for (let wi = 0; wi < keptWords.length; wi++) {
    if (consumedWords[wi]) { if (cur.length) { runs.push(cur); cur = []; } continue; }
    if (cur.length && keptWords[wi].start - cur[cur.length - 1].end > 0.8) { runs.push(cur); cur = []; }
    cur.push(keptWords[wi]);
  }
  if (cur.length) runs.push(cur);
  return runs.filter(r => r.length);
}

// ── 断句单元：文案按标点切段 → 字符对齐 → 每段映射到词集合 ──
// 断句决策源（优先级）：
//   1. Agent 决策（2_分析/字幕断句.json，{"lines":[...]}）—— 执行本 Skill 的大模型直接产出，
//      拥有识别稿+文案完整上下文，无需外调 API；与外部 LLM 同样受【逐字硬校验】约束，
//      各行去标点拼接必须与文案内容字符逐字一致，否则弃用回退。
//   2. 文案标点切分（用户手写标点=语义断点）
//   3. 识别稿校正句（无文案时兜底）
/**
 * 审核页定版文本 → 语义断句（2026-11-10 建，2026-11-11 改口径）
 *
 * 背景：2026-11-11 起分行断句已前置到审核页——用户会逐行看到、还能手动合并／拆分，
 * 出片按她审过的分行原样执行。所以这里生成的「初版分行」会被下发到审核包，
 * 必须**按语义**：字幕不能断在「散场」「没出事」「铺子」中间。
 * 现实约束：ASR 词表是**单字粒度**（一个字一个词），所以「按词边界切」等于没有约束——
 * 第一版就是栽在这（切出「一样散 / 场了」）。因此这里改成「断点评分 + 贪心装行」：
 *   断点按优先级排队：① Agent 断句行边界（语义组）② 句末标点 ③ 句中标点
 *   ④ 连词/转折词前 ⑤ 任意字间隙（实在没有可断点时）
 * 每行在 ≤maxLen 的窗口里挑「优先级最高、且最靠后」的断点，语义优先于凑满字数。
 *
 * 断点位置怎么来：审核页文本没有标点，需要把**飞书文案的标点**和 **Agent 断句的行边界**
 * 用 LCS 投影过来（两者与定版文本有 2~4% 字差，投影容忍到 85%/90%）。
 * 输出行拼接后逐字等于审核页定版文本，所以下游逐字校验必然通过。
 */
function buildReviewLines(scriptText, agentLines, maxLen) {
  const strip = (x) => [...String(x || '')].filter(ch => !PUNCT_RE.test(ch));
  // 只取「保留段内」的词：keptWords 目前只按删除词集过滤，没有排除页面删掉的整段；
  // 不按 finalKeeps 再过一遍，被删段落的词会混进字幕（实测多出 14 字）。
  // 用「区间有交集」而不是「中点在内」：词跨在剪辑点上时中点可能落到段外，实测丢过一个「事」。
  const inKeep = (w) => {
    const a = Number(w.start), b = Number(w.end);
    const mid = (a + b) / 2;
    return finalKeeps.some(k => (a < k.end && b > k.start) || (mid >= k.start && mid <= k.end));
  };
  const survWords = keptWords.filter(inKeep);
  const words = [];
  const wordSrc = [];   // words[i] 对应的源词对象（srcIdx 用来认出「她明确改过的字」）
  const wordSrcIdx = []; // words[i] 在 survWords 里的下标（把校正结果写回词文本时用）
  survWords.forEach((w, wi) => {
    const cs = strip(w.text);
    if (cs.length) { words.push(cs); wordSrc.push(w); wordSrcIdx.push(wi); }
  });
  if (!words.length) return null;
  const text = [];
  const textOwner = [];  // text[pos] → {wi: survWords 下标, off: 词内第几个字}
  words.forEach((cs, k) => cs.forEach((ch, off) => {
    text.push(ch); textOwner.push({ wi: wordSrcIdx[k], off });
  }));
  const N = text.length;

  // 断点表：pos → 优先级（数字越小越优先）
  const PRIO = { agent: 0, strong: 1, weak: 2, soft: 3, word: 4 };
  const cuts = new Map();
  const addCut = (p, prio) => {
    if (p <= 0 || p >= N) return;
    const cur = cuts.get(p);
    if (cur === undefined || prio < cur) cuts.set(p, prio);
  };
  let label = '';
  let softMaxLen = 0;   // Agent 行长节奏（低置信时只借节奏、不借位置）

  // ① Agent 断句行边界（语义组）
  let agentOk = false;
  const refLine = agentLines ? strip(agentLines.join('')).join('') : '';
  if (refLine) {
    const { map, hit } = lcsMap([...refLine], text);
    const sim = hit / Math.max(refLine.length, N);
    if (sim >= 0.9) {
      const lens = agentLines.map(l => strip(l).length);
      let acc = 0;
      for (let i = 0; i < lens.length - 1; i++) {
        acc += lens[i];
        const at = Math.min(acc, map.length - 1);
        // 2026-11-11 修 off-by-one：at 是「下一行首字」在 refLine 里的下标，
        // map[at] 已经是它在定版文本里的位置——断点就落在这里。原来是 map[at]+1，
        // 每个 Agent 语义边界都往后挪一个字，实测把「了｜没出事」切成「了没｜出事」、
        // 「的｜铺子」切成「的铺｜子」，分行前置后用户逐行审会一眼看到断在词中间。
        if (map[at] >= 0) addCut(map[at], PRIO.agent);
        if (process.env.KOUBO_DEBUG_BREAKS) {
          const p = map[at];
          console.log(`  [break] agent#${i + 1} acc=${acc} map=${map[at]} → ...${text.slice(Math.max(0, p - 5), p).join('')}｜${text.slice(p, p + 6).join('')}...`);
        }
      }
      agentOk = true;
      label = `Agent 断句 ${agentLines.length} 行，对齐 ${(sim * 100).toFixed(0)}%`;
    } else if (agentLines.length) {
      // 2026-11-11：位置投影不可靠（<90% 对齐）时，别整份丢掉 Agent 的判断——
      // 它的**行长节奏**仍然有效。用平均行长收口，装行时按这个节奏断，
      // 避免退回「每行 6 字」的机械碎切。断点仍走标点/停顿/连词。
      const lens = agentLines.map(l => strip(l).length).filter(n => n > 0);
      const avg = lens.length ? lens.reduce((a, b) => a + b, 0) / lens.length : 0;
      if (avg >= 8 && avg <= 16) {
        softMaxLen = Math.round(avg);
        label = `Agent 行长节奏 ${softMaxLen} 字（对齐仅 ${(sim * 100).toFixed(0)}%，位置投影不可靠，只借节奏）`;
      }
    }
  }

  // ②③ 文案标点投影（强/弱）
  let punctOk = false;
  if (scriptText) {
    const sChars = [...normText(scriptText)];
    const sc = sChars.filter(ch => !PUNCT_RE.test(ch));
    const { map, hit } = lcsMap(sc, text);
    const sim = hit / Math.max(sc.length, N);
    if (sim >= 0.85) {
      let k = 0;
      for (const ch of sChars) {
        if (PUNCT_RE.test(ch)) {
          if (k > 0 && map[k - 1] >= 0) {
            addCut(map[k - 1] + 1, /[。！？!?]/.test(ch) ? PRIO.strong : PRIO.weak);
          }
        } else k++;
      }
      punctOk = true;
      if (!label) label = `文案标点投影，对齐 ${(sim * 100).toFixed(0)}%`;
      else label += ` + 标点投影 ${(sim * 100).toFixed(0)}%`;
    }
  }

  // ④ 连词/转折词前（兜底语义断点）
  const LINK_WORDS = ['但是', '所以', '因为', '然后', '而且', '其实', '另外', '不过', '可是', '结果', '就是', '如果', '虽然', '只要', '不是'];
  for (let p = 2; p < N - 2; p++) {
    const head = text[p] + (text[p + 1] || '');
    if (LINK_WORDS.some(w => w.startsWith(head) || head === w)) {
      if (!cuts.has(p)) addCut(p, PRIO.soft);
    }
  }

  // ④b 自然停顿（2026-11-11）：ASR-only 没有文案标点时，口播的停顿就是句读。
  // 以前这里只剩「连词 + 任意字间隙」，Agent 断句一旦不可用就退化成按字数硬切；
  // 用 silence_periods 里 ≥0.3s 的停顿当语义断点，比字间隙靠谱得多。
  // 有文案标点时不需要它（标点已经覆盖），所以只在 punctOk=false 时启用。
  if (!punctOk && Array.isArray(silencePeriods) && silencePeriods.length) {
    const posOfWord = new Array(words.length);
    let accPos = 0;
    for (let wi = 0; wi < words.length; wi++) { posOfWord[wi] = accPos; accPos += words[wi].length; }
    let nPause = 0;
    for (const sp of silencePeriods) {
      if (!sp || !(sp.end > sp.start)) continue;
      if (sp.end - sp.start < 0.3) continue;              // 太短的停顿不是句读
      let wi = -1;
      for (let k = 0; k < survWords.length; k++) {
        if (survWords[k].start >= sp.end - 0.05) { wi = k; break; }
      }
      if (wi > 0 && posOfWord[wi] > 0) { addCut(posOfWord[wi], PRIO.soft); nPause++; }
    }
    if (nPause && !label) label = `自然停顿 ${nPause} 处（无文案标点，按气口断句）`;
  }

  // ⑤ 任意字间隙（最后手段）
  {
    let acc = 0;
    for (const cs of words) { acc += cs.length; addCut(acc, PRIO.word); }
  }

  // ⑥ 高置信单字修正（2026-11-10 用户定调）
  // 默认字幕文本 = 审核页定版文本（她改过的字说了算）。但识别稿里必然有她没顾上改的错字，
  // 而**飞书文案是她自己写的逐字稿**——同一位置上的一对一单字差异，几乎必然是 ASR 错字
  // （实测：劲壮→劲仗、这些人呐→啊、可怜那→哪、平平安安的→地）。
  // 判据收紧到「一对一、单字、两边都是汉字」：整词增删、数字/英文、长度变化一律不动，
  // 因为这些可能是她现场发挥或刻意删改，不是错字。改动全部留痕，写进 subtitles_final.json。
  const scriptFixes = [];
  // 她明确改过的字（审核页 corrections 指向该词）不参与「按文案校正」：
  // 2026-11-10 定调是「审核页**没审到**的地方，Agent 才能按文案确定正字」——
  // 她改过的字属于「已审到」，文案再对也不许覆盖。
  // 实测 2026-11-11：她把「使不了」改成「到不了」（文案原文是「使」），
  // 这步会把规划文本改回「使」。最终字幕文本另有来源所以没被带偏，
  // 但规划文本一漂，断点就跟着漂，日志读起来也像是把她的字改掉了。
  const explicitPos = new Set();
  {
    let acc = 0;
    for (let wi = 0; wi < words.length; wi++) {
      const src = wordSrc[wi];
      const key = (src && src.srcIdx !== undefined) ? String(src.srcIdx) : null;
      if (key !== null && corrections && corrections[key] !== undefined) {
        for (let k = 0; k < words[wi].length; k++) explicitPos.add(acc + k);
      }
      acc += words[wi].length;
    }
  }
  if (scriptText) {
    const a = [...normText(scriptText)].filter(ch => !PUNCT_RE.test(ch));
    // 用 opcodes 找「一对一等长替换」
    const n = a.length, m = N;
    if (n && m && n * m <= 4e6) {
      const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
      for (let i = n - 1; i >= 0; i--) {
        const dpi = dp[i], dpi1 = dp[i + 1], ai = a[i];
        for (let j = m - 1; j >= 0; j--) {
          dpi[j] = ai === text[j] ? dpi1[j + 1] + 1 : Math.max(dpi1[j], dpi[j + 1]);
        }
      }
      let i = 0, j = 0;
      const ops = [];
      while (i < n && j < m) {
        if (a[i] === text[j]) { ops.push(['=', i, j]); i++; j++; }
        else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', i, j]); i++; }
        else { ops.push(['+', i, j]); j++; }
      }
      while (i < n) { ops.push(['-', i, j]); i++; }
      while (j < m) { ops.push(['+', i, j]); j++; }
      // 把连续的非 '=' 归成一组，组内一边只有 1 字才对调
      let k = 0;
      while (k < ops.length) {
        if (ops[k][0] === '=') { k++; continue; }
        const group = [];
        while (k < ops.length && ops[k][0] !== '=') { group.push(ops[k]); k++; }
        const dels = group.filter(o => o[0] === '-');
        const ins = group.filter(o => o[0] === '+');
        if (dels.length === 1 && ins.length === 1) {
          const from = text[ins[0][2]];
          const to = a[dels[0][1]];
          const cjk = (ch) => /[\u4e00-\u9fa5]/.test(ch || '');
          if (cjk(from) && cjk(to) && !explicitPos.has(ins[0][2])) {
            scriptFixes.push({ pos: ins[0][2], from, to,
              ctx: text.slice(Math.max(0, ins[0][2] - 5), ins[0][2]).join('') + '[' + from + '→' + to + ']'
                + text.slice(ins[0][2] + 1, ins[0][2] + 6).join('') });
            text[ins[0][2]] = to;
          }
        }
      }
    }
    if (scriptFixes.length && scriptFixes.length > Math.max(6, Math.round(N * 0.05))) {
      console.warn(`⚠️ 文案比对的单字差异过多（${scriptFixes.length} 处 > 5%），判为口播与文案整体不同，放弃逐字修正`);
      for (const f of scriptFixes) text[f.pos] = f.from;   // 回滚
      scriptFixes.length = 0;
    }
  }

  const cands = [...cuts.entries()].map(([p, prio]) => ({ p, prio })).sort((a, b) => a.p - b.p);

  // 贪心装行：窗口 (s+minLen, s+maxLen] 内挑「优先级最高、同级取最靠后」
  const MIN_LEN = 5;
  const ranges = [];
  let s0 = 0;
  let guard = 0;
  // 行长上限：有 Agent 行长节奏时跟它走（低置信兜底），否则用 --max-len
  const limit = softMaxLen || maxLen;
  while (s0 < N && guard++ < 1000) {
    const remain = N - s0;
    if (remain <= limit) { ranges.push([s0, N]); break; }
    const win = cands.filter(c => c.p > s0 + MIN_LEN && c.p <= s0 + limit);
    // 2026-11-11 修：原顺序把 PRIO 值最小的 Agent 语义组（0）排到标点（1/2）后面；
    // 文案标点经 LCS 投影会漂 1~2 字，抢在语义组前面就切出「没/出事」「铺/子」。
    // 现在按优先级值升序：Agent 语义组 > 句末标点 > 句中标点 > 连词 > 任意字间隙兜底。
    const SEM = [PRIO.agent, PRIO.strong, PRIO.weak, PRIO.soft];
    const choose = (arr, prios) => {
      for (const pr of prios) {
        const ps = arr.filter(c => c.prio === pr).map(c => c.p);
        if (ps.length) return Math.max(...ps);   // 同级取最靠后，尽量把行装满
      }
      return -1;
    };
    let best = choose(win, SEM);
    if (best < 0) {
      // 窗口内没有语义断点时，宁可让行多 3 字，也不要为了凑满 16 字把「不在当天」劈开。
      // 2026-11-11 实测：16 字硬窗口把 Agent 的「…从来不在当天」切成「…从来不 / 在当天…」。
      best = choose(cands.filter(c => c.p > s0 + MIN_LEN && c.p <= s0 + limit + 3), SEM);
    }
    if (best < 0) {
      const ps = win.filter(c => c.prio === PRIO.word).map(c => c.p);
      best = ps.length ? Math.max(...ps) : Math.min(s0 + limit, N);
    }
    ranges.push([s0, best]);
    s0 = best;
  }

  // ≤2 字的碎行并入邻行
  for (let i = 0; i < ranges.length; i++) {
    const len = ranges[i][1] - ranges[i][0];
    if (len > 2 || ranges.length < 2) continue;
    const prev = ranges[i - 1], next = ranges[i + 1];
    if (prev && (prev[1] - prev[0]) + len <= limit + 3) { prev[1] = ranges[i][1]; ranges.splice(i, 1); i--; }
    else if (next && len + (next[1] - next[0]) <= limit + 3) { ranges[i][1] = next[1]; ranges.splice(i + 1, 1); }
  }

  const lines = ranges.filter(r => r[1] > r[0]).map(r => text.slice(r[0], r[1]).join(''));
  const total = lines.reduce((a, l) => a + [...l].length, 0);
  if (total !== N) {
    console.warn(`⚠️ 审核页断句字符数不守恒（${total} vs ${N}），放弃该基准`);
    return null;
  }
  const tags = [];
  if (agentOk) tags.push('Agent 语义组');
  if (punctOk) tags.push('文案标点');

  // ── 2026-11-12：把按文案校正的单字真正写回词文本 ──
  // 以前 scriptFixes 只改了本地 text 数组（用来生成 gen.lines），survWords 仍是原字。
  // 页面定版分行（lineBreakSource='page'）从 keptWords 拼行时，这层校正整段丢失：
  // reviewTextFixes 里留了「死→实」，成片 cue 却还是「闭死」。
  // 现在把修正应用到返回的 keptWords，page 分支与 agent 分支都拿到同一份正字。
  // explicitPos 已排除「她明确改过的字」（script_corrections / 页面回灌的 corrections），
  // 所以不会覆盖用户在审核页手改的结果。
  let patchedWords = survWords;
  if (scriptFixes.length) {
    patchedWords = survWords.map(w => Object.assign({}, w));
    for (const f of scriptFixes) {
      const own = textOwner[f.pos];
      if (!own) continue;
      const w = patchedWords[own.wi];
      if (!w) continue;
      const chars = [...String(w.text || '')];
      if (own.off < 0 || own.off >= chars.length) continue;
      chars[own.off] = f.to;
      w.text = chars.join('');
    }
  }
  return {
    lines,
    label: (label || '无标点，按字间隙兜底') + `｜断点依据 ${tags.join('+') || '词边界'}`,
    chars: N, keptWords: patchedWords, fixes: scriptFixes,
    // 2026-11-11：把「Agent 语义组到底有没有生效」带出去，供 lineBreakSource / 降级标记判定。
    // 以前只要 buildReviewLines 没抛错就算成功，agentOk=false 时也标成 agent+punct，回退被藏住了。
    agentOk, punctOk,
  };
}

let sentenceUnits = null;   // [{text, ws}]
let scriptSource = null;
let spokenExtraRuns = [];   // 说出口但文案没有的词片段（[{text,start,end,ws}]，字幕跟随实际音频）
let missedScriptRuns = [];  // 文案有但未对齐的字片段（漏说/漏识别，仅报告）
let usingAgentBreaks = false;
let coverage = null;   // 2026-11-02 修复：ASR-only 分支也要有 coverage（飞书分支内赋值）
let align = null;      // 2026-11-02 修复：同上，落盘 alignHit/alignTotal 用
// 2026-11-28：文案逐字命中 / 借时间 / 整段丢弃 三项分开落盘。
// 「逐字命中」= ASR 真听出这个字；「借时间」= 文案有字、ASR 没吐出（认错/漏识），
// 字幕仍显示文案正字、时间随所属行；「整段丢弃」= 整段无任何音频落点（漏说），必须为 0。
let alignExact = null;
let alignBorrowed = 0;
let alignDropped = 0;
const breaksFile = readJSON(path.join(ws, '2_分析', '字幕断句.json'));
let agentLines = null;
if (breaksFile) {
  const cand = Array.isArray(breaksFile) ? breaksFile : breaksFile.lines;
  if (Array.isArray(cand) && cand.length && cand.every(l => typeof l === 'string' && l.trim())) agentLines = cand;
}
let reviewBasis = false;      // 本次是否走「审核页定版文本」基准
let reviewTextFixes = [];     // 审核页遗漏、按文案校正的单字（留痕）
let breakLabel = null;        // 断句来源说明（落进 scriptSource，便于事后追）
let reviewGen = null;         // buildReviewLines 的产物（含 agentOk/punctOk，供降级判定）
if (SUB_BASIS === 'review') {
  const gen = buildReviewLines(scriptText, agentLines, maxLen);
  reviewGen = gen;
  if (gen && gen.lines && gen.lines.length) {
    agentLines = gen.lines;      // 文本逐字 = 审核页定版文本，行边界来自语义断点
    // 词表同步收窄到保留段内：下游 ASR 分支按 keptWords 逐字消费与取时间
    if (gen.keptWords) { keptWords.length = 0; keptWords.push(...gen.keptWords); }
    if (gen.fixes && gen.fixes.length) {
      reviewTextFixes = gen.fixes;
      console.log(`✍️ 按飞书文案校正审核页遗漏的 ASR 识别错误 ${gen.fixes.length} 处：`
        + gen.fixes.slice(0, 6).map(f => `${f.from}→${f.to}`).join('、'));
    }
    breakLabel = gen.label;
    reviewBasis = true;
    console.log(`🧩 断句基准=审核页定版文本｜${gen.label}｜${gen.lines.length} 行 / ${gen.chars} 字`);
  } else {
    console.warn('⚠️ 未能按审核页定版文本生成断句，退回原有链路（文案/识别稿）');
  }
}
if (scriptText && !agentLines && !reviewBasis) {
  console.log('· 未发现 2_分析/字幕断句.json，走文案标点自动切分（Agent 可预写断句决策文件接管）');
}
if (scriptText && !reviewBasis) {
  // 文案切成「段」：所有标点（。！？；，、：）都是语义切分点——这是用户手写的断句
  // （若 Agent 已提供断句决策且逐字校验通过，则用 Agent 的行替代标点切分）
  let hardSegs;
  if (agentLines) {
    const scriptChars = [...scriptText].filter(ch => !PUNCT_RE.test(ch)).join('');
    const lineChars = [...agentLines.join('')].filter(ch => !PUNCT_RE.test(ch)).join('');
    if (lineChars === scriptChars) {
      hardSegs = agentLines.map(l => [...l].filter(ch => !PUNCT_RE.test(ch)));
      usingAgentBreaks = true;
      console.log(`🤖 断句决策来源: 执行 Agent（${agentLines.length} 行，逐字校验通过 ✓）`);
    } else {
      // 2026-11-11（用户要求）：路径 A 也不再要求逐字全等。
      // 旧逻辑差一个字就把整份 Agent 断句作废、退回标点机械切（实测一条片子只差 4 个「」
      // 就让 150 行全废）。现在改用 LCS 把 Agent 的**行边界投影到文案字序**：
      // 断点仍是 Agent 的语义边界，切出来的字仍严格来自文案，下游 alignScriptToWords
      // 的逐字消费不会错位。对齐 <85% 才真的放弃（那种情况投影会乱）。
      const a = [...lineChars], b = [...scriptChars];
      const { map, hit } = lcsMap(a, b);
      const sim = hit / Math.max(a.length, b.length, 1);
      const lens = agentLines.map(l => [...l].filter(ch => !PUNCT_RE.test(ch)).length);
      let bounds = null;
      let mode = '';
      if (sim >= 0.85 && b.length) {
        // 字差小（<15%）：按累计位置精确投影，断点准
        bounds = [0];
        let acc = 0;
        for (let i = 0; i < lens.length - 1; i++) {
          acc += lens[i];
          if (acc >= a.length) break;
          const at = Math.min(acc, map.length - 1);
          const p = map[at];                       // 下一行首字在文案里的位置 = 断点
          if (p > bounds[bounds.length - 1] && p < b.length) bounds.push(p);
        }
        bounds.push(b.length);
        mode = `位置投影，对齐 ${(sim * 100).toFixed(0)}%`;
      } else if (sim >= 0.6 && b.length) {
        // 字差大（15%~40%）：多半是口播现场发挥比文案多。累计位置不可靠，
        // 改成「每行最后一个能对上文案的字」做断点——文案没有的字自然跳过，
        // 但换行节奏仍来自 Agent 的语义分组。
        bounds = [0];
        let s = 0;
        for (const len of lens) {
          let last = -1;
          for (let i = s; i < Math.min(s + len, map.length); i++) if (map[i] >= 0) last = map[i];
          if (last >= bounds[bounds.length - 1] && last + 1 < b.length) bounds.push(last + 1);
          s += len;
        }
        bounds.push(b.length);
        mode = `按行匹配投影，对齐 ${(sim * 100).toFixed(0)}%（口播比文案多 ${Math.max(0, a.length - b.length)} 字）`;
      }
      if (bounds && bounds.length >= 2) {
        const segs = [];
        for (let i = 0; i < bounds.length - 1; i++) {
          const seg = b.slice(bounds[i], bounds[i + 1]);
          if (seg.length) segs.push(seg);
        }
        // 投影后行数太少 = 断点基本没落上，宁可按标点切也不要把整段塞成一行
        if (segs.length >= Math.max(2, Math.round(lens.length * 0.35))) {
          hardSegs = segs;
          usingAgentBreaks = true;
          console.log(`🤖 断句决策来源: 执行 Agent（${agentLines.length} 行 → 投影 ${segs.length} 段，${mode} ✓）`);
          if (sim < 0.95) console.warn(`   · 不要求逐字全等：断点按 LCS 投影到文案字序，文案没有的字由偏差 cue 处理`);
        } else {
          console.warn(`⚠️ Agent 断句投影后只剩 ${segs.length} 段（原 ${lens.length} 行），断点几乎没落上，回退文案标点切分`);
        }
      } else {
        // 对齐太低（<60%：口播与文案基本是两套话）才回退，且必须打印差异位置，不能静默
        console.warn(`⚠️ Agent 断句与文案对齐仅 ${(sim * 100).toFixed(0)}%（<60%，lineChars=${lineChars.length} vs scriptChars=${scriptChars.length}），放弃投影、回退文案标点切分！`);
        const minLen = Math.min(lineChars.length, scriptChars.length);
        let diffAt = -1;
        for (let i = 0; i < minLen; i++) { if (lineChars[i] !== scriptChars[i]) { diffAt = i; break; } }
        if (diffAt >= 0) {
          const ctx = (s, i) => s.slice(Math.max(0, i - 8), i + 12);
          console.warn(`   首个差异@${diffAt}:`);
          console.warn(`     文案: ...${ctx(scriptChars, diffAt)}...`);
          console.warn(`     断句: ...${ctx(lineChars, diffAt)}...`);
        } else {
          console.warn(`   前缀一致但长度不同: 文案尾...${scriptChars.slice(-20)} vs 断句尾...${lineChars.slice(-20)}`);
        }
        console.warn(`   → 检查 2_分析/字幕断句.json：多半是行数太少/漏了大段，或口播与文案整体不同`);
      }
    }
  }
  if (!hardSegs) {
    hardSegs = [];
    let cur = [];
    for (const ch of scriptText) {
      if (PUNCT_RE.test(ch)) { if (cur.length) { hardSegs.push(cur); cur = []; } }
      else cur.push(ch);
    }
    if (cur.length) hardSegs.push(cur);
  }

  align = alignScriptToWords(scriptText);
  const origChars = align.origChars;
  const origWi = align.origWi;
  const origRunEnd = align.origRunEnd;
  const contentIdx = align.contentIdx;
  alignExact = align.hit;
  coverage = align.coverage;
  console.log(`📖 原文案字符对齐: 逐字命中 ${align.hit}/${align.total}（${Math.round(coverage * 100)}%）；`
    + `未命中的字按文案正字保留、时间借相邻词，不再从字幕里剔除`);

  // ── 偏差检测：说出口但文案没有的片段（真实发挥/口误）+ 文案有但没说的字 ──
  // 处理策略：① 同音/形近差异已在 corrections 阶段对齐到文案（听不出差别，字幕用文案）
  //           ② 说出口但文案没有 → 字幕跟随实际音频（ASR 文本，观众听到什么显示什么）
  //           ③ 与文案矛盾的口误/跑偏 → 交由 llm_judge_sentences（步骤5.3）判定整句剪删
  spokenExtraRuns = detectSpokenExtra(align.consumedWords);
  missedScriptRuns = align.missedScriptRuns;
  if (spokenExtraRuns.length || missedScriptRuns.length) {
    console.log(`🔍 文案出入: 说出口但文案没有 ${spokenExtraRuns.length} 段（${spokenExtraRuns.map(r => r.map(w => w.text).join('')).join(' / ') || '-'}）| 文案有但未对齐 ${missedScriptRuns.length} 处（${missedScriptRuns.slice(0, 5).join(' / ') || '-'}）`);
  }

  if (coverage >= 0.85) {
    // ── 出字幕（2026-11-28 改口径：文本以文案为准，绝不因对齐不上而删字）──
    // 旧版只把「对上了音频的字」push 进文本，对齐不上的文案字被无声剔除，
    // 结果用户每一条都得回剪映手改字幕（本次 4 处：2012 / 42岁 / 一家人 / 晴天的上午）。
    // 新口径：整段文本 = 文案原字（数字保持阿拉伯数字）；只有「整段一个字都对不上」
    // （漏说 / ASR 整段丢失）才跳过该段并在出入清单里报出来。
    const segCharTotal = hardSegs.reduce((a, s) => a + s.length, 0);
    if (segCharTotal !== contentIdx.length) {
      console.warn(`⚠️ 断句字符数 ${segCharTotal} ≠ 文案内容字 ${contentIdx.length}，按顺序回指可能错位（断句文件与文案不一致）`);
    }
    let units = [];
    let ptr = 0;
    let skippedSegs = 0;
    let droppedChars = 0;
    let borrowedChars = 0;
    let anchoredChars = 0;
    for (const seg of hardSegs) {
      const idxs = contentIdx.slice(ptr, ptr + seg.length);
      ptr += seg.length;
      const anchors = idxs.map(oi => origWi[oi]);
      if (!anchors.some(a => a >= 0)) { skippedSegs++; droppedChars += seg.length; continue; }
      const wset = [];
      const seen = new Set();
      for (let k = 0; k < anchors.length; k++) {
        const wi = anchors[k];
        if (wi < 0) { borrowedChars++; continue; }   // 该字没有独立音频词：字保留，时间随本段
        anchoredChars++;
        const end = origRunEnd[idxs[k]] >= 0 ? origRunEnd[idxs[k]] : wi;
        for (let q = wi; q <= end; q++) { if (seen.has(q)) continue; seen.add(q); wset.push(q); }
      }
      units.push({ text: seg.join(''), ws: wset.map(wi => keptWords[wi]) });
    }
    alignBorrowed = borrowedChars;
    alignDropped = droppedChars;
    if (skippedSegs) console.warn(`· ${skippedSegs} 段文案字全都没对上识别稿（整段漏说/漏识别），已跳过并在出入清单报出`);
    if (borrowedChars) console.log(`· ${anchoredChars} 字有独立音频词、${borrowedChars} 字时间借相邻词（文案正字保留，不删字）`);
    // 交付口径：锚定率 = 有音频落的字 / 文案内容字（跳过整段才算丢）
    coverage = contentIdx.length ? (contentIdx.length - droppedChars) / contentIdx.length : 0;
    if (units.length) {
      const final = [];
      for (const u of units) {
        // Agent 断句：语义优先，不做强制再切（行长由 Agent 对语义与画幅负责）
        if (u.text.length <= maxLen || usingAgentBreaks) { final.push(u); continue; }
        // 无标点超长段（用户一句话没断）：按词界 breakSegment 兜底
        for (const l of breakSegment(u.ws, maxLen)) {
          final.push({ text: l.text, ws: l.words || [] });
        }
      }
      // ≤2字行并入相邻行
      for (let i = 0; i < final.length; i++) {
        const e = final[i];
        if (e.text.length <= 2 && final.length > 1) {
          const prev = final[i - 1], next = final[i + 1];
          if (prev && prev.text.length + e.text.length <= maxLen + 4) {
            prev.text += e.text; prev.ws = prev.ws.concat(e.ws); final.splice(i, 1); i--;
          } else if (next && e.text.length + next.text.length <= maxLen + 4) {
            e.text += next.text; e.ws = e.ws.concat(next.ws); final.splice(i + 1, 1); i--;
          }
        }
      }
      sentenceUnits = final;
      scriptSource = usingAgentBreaks ? '执行 Agent 断句决策' : (scriptOrigin + '（字符级对齐）');
      console.log(`📖 断句=${usingAgentBreaks ? 'Agent 决策' : scriptOrigin + '标点'}切分：${units.length} 段 → ${final.length} cues`);
    } else {
      console.warn('⚠️ 原文案存在无对齐词的段（覆盖不足），回退识别稿校正句');
    }
  } else {
    console.warn(`⚠️ 原文案逐字命中 ${Math.round(coverage * 100)}%（<85%），回退识别稿校正句`);
  }
} else if (agentLines) {
  // ── ASR-only 兜底：无飞书文案，Agent 断句校验基准=识别稿（应用更正后）的词字流 ──
  // 2026-10-30 修订：Agent 必须在环——逐字校验只卡「字数不一致」；字数一致但含少量
  // 同音字差异（如 遐→瞎、晌→下、他→它，实测 485 字仅 3 处）时仍执行 Agent 断句，
  // 文本以 Agent 行为准（语义/正字更可靠）。之前的严格逐字相等会让整体回退到机械
  // 的识别稿句子，实测丢字（「旁人再急」的「急」）+ 语义断行全丢（「说穿啦」没分行）。
  // 口径统一：wordsJoin 与 lineJoin 同样去标点/空白（实测有 2 个纯空格的非 gap 词，
  // 939 vs 937 差 2 字导致校验假失败回退）
  const wordsJoin = keptWords.map(w => [...w.text].filter(ch => !PUNCT_RE.test(ch)).join('')).join('');
  const lineJoin = agentLines.map(l => [...l].filter(ch => !PUNCT_RE.test(ch)).join('')).join('');
  const sameLen = lineJoin.length === wordsJoin.length;
  let samePos = 0;
  if (sameLen) { for (let i = 0; i < wordsJoin.length; i++) if (lineJoin[i] === wordsJoin[i]) samePos++; }
  const similarity = wordsJoin.length ? samePos / wordsJoin.length : 0;
  if (lineJoin === wordsJoin || (sameLen && similarity >= 0.95)) {
    const units2 = []; let wi = 0, ok2 = true;
    for (const line of agentLines) {
      const want = [...line].filter(ch => !PUNCT_RE.test(ch)).length;
      if (!want) continue;
      const ws = []; let got = 0;
      while (wi < keptWords.length && got < want) {
        const contrib = [...keptWords[wi].text].filter(ch => !PUNCT_RE.test(ch)).length;
        if (contrib === 0) { wi++; continue; }   // 空白词不贡献字数，跳过不占行
        ws.push(keptWords[wi]); got += contrib; wi++;
      }
      if (got !== want) { ok2 = false; break; }
      units2.push({ text: line.replace(new RegExp(PUNCT_RE.source, 'g'), ''), ws });
    }
    if (ok2 && wi === keptWords.length && units2.length) {
      sentenceUnits = units2;
      usingAgentBreaks = true;
      const fixed = wordsJoin.length - samePos;
      scriptSource = breakLabel
        ? `审核页定版文本（${breakLabel}）`
        : '执行 Agent 断句决策（ASR-only' + (fixed > 0 ? `，Agent 修正同音字 ${fixed} 处` : '') + '）';
      console.log(`🤖 断句决策来源: 执行 Agent（ASR-only，${agentLines.length} 行，相似度 ${(similarity * 100).toFixed(1)}%${fixed > 0 ? `，${fixed} 处同音字以 Agent 为准` : ''} ✓）`);
    } else {
      console.warn('⚠️ Agent 断句（ASR-only）词长消费不齐，回退识别稿校正句');
    }
  } else {
    console.warn(`⚠️ Agent 断句（ASR-only）与识别稿字数不一致（${lineJoin.length} vs ${wordsJoin.length} 字，相似度 ${(similarity * 100).toFixed(1)}%），回退识别稿校正句`);
  }
}
if (!sentenceUnits) {
  // 回退：识别稿校正句（sentence_map 逻辑）
  scriptSource = '识别稿校正句';
  const sentMap = readJSON(path.join(ws, '2_分析', 'sentence_map.json'));
  sentenceUnits = [];
  if (Array.isArray(sentMap) && sentMap.length) {
    for (const s of sentMap) {
      const words = [];
      let text = '';
      for (let i = s.startIdx; i <= s.endIdx; i++) {
        const w = reviewWords[i];
        if (w && !w.isGap && !deletedIdx.has(i)) {
          const t = (corrections[i] !== undefined) ? corrections[i] : w.text;
          text += t;
          words.push({ text: t, start: w.start, end: w.end });
        }
      }
      if (text.trim()) sentenceUnits.push({ text, ws: words });
    }
  } else {
    let cur = '', curWords = [];
    reviewWords.forEach((w, i) => {
      if (w.isGap) { if (cur) { sentenceUnits.push({ text: cur, ws: curWords }); cur = ''; curWords = []; } return; }
      if (deletedIdx.has(i)) return;
      const t = (corrections[i] !== undefined) ? corrections[i] : w.text;
      cur += t; curWords.push({ text: t, start: w.start, end: w.end, srcIdx: i });
    });
    if (cur) sentenceUnits.push({ text: cur, ws: curWords });
  }
  // 漏词兜底（2026-10-30）：sentence_map 的句子边界可能把个别词跳过
  // （实测 ASR 按停顿分句把「急」从「旁人再|急|替不了我过日子」里单独切出，边界写错导致
  //  idx 160 不在任何 startIdx..endIdx 内 → 字幕丢「急」）。
  // 检查所有非 gap、未删除的词是否被覆盖；漏掉的吸附到时间上更近的相邻句子。
  {
    const covered = new Set();
    for (const u of sentenceUnits) for (const w of u.ws) covered.add(w.start + '|' + w.end + '|' + w.text);
    const bucket = sentenceUnits.slice();
    for (let i = 0; i < reviewWords.length; i++) {
      const w = reviewWords[i];
      if (!w || w.isGap || deletedIdx.has(i)) continue;
      const t = (corrections[i] !== undefined) ? corrections[i] : w.text;
      const key = w.start + '|' + w.end + '|' + t;
      if (covered.has(key)) continue;
      // 找时间上最近的单元：前单元末词 vs 后单元首词
      let best = -1, bestDist = Infinity, insertAfter = false;
      for (let k = 0; k < bucket.length; k++) {
        const u = bucket[k];
        if (!u.ws.length) continue;
        const dPrev = Math.abs(w.start - u.ws[u.ws.length - 1].end);
        const dNext = Math.abs(u.ws[0].start - w.end);
        if (dPrev < bestDist) { bestDist = dPrev; best = k; insertAfter = true; }
        if (dNext < bestDist) { bestDist = dNext; best = k; insertAfter = false; }
      }
      const nw = { text: t, start: w.start, end: w.end, srcIdx: i };
      if (best >= 0) {
        const u = bucket[best];
        if (insertAfter) { u.text += t; u.ws.push(nw); }
        else { u.text = t + u.text; u.ws.unshift(nw); }
        console.warn(`⚠️ 漏词吸附兜底：「${t}」（${w.start.toFixed(2)}s）不在任何句子单元内，已并入「${bucket[best].text.slice(0, 12)}…」`);
      } else {
        sentenceUnits.push({ text: t, ws: [nw] });
        console.warn(`⚠️ 漏词吸附兜底：「${t}」独立成句`);
      }
    }
  }
}
// 词集对象 → 顺序化（防乱序）
for (const u of sentenceUnits) {
  u.ws.sort((a, b) => a.start - b.start);
}

(async () => {
  let lineMethod = 'deterministic';
  let lineEntries = [];  // [{text, ws}] ws=词对象（源时间，带 srcIdx）

  // ── 页面定版分行（2026-11-11 前置改造，最高优先级）──
  // 用户在审核页看过、甚至手动合并/拆分过的分行，出片必须原样执行。
  // 断点存的是 words.json 的原词下标：她后来删掉的词映射时自动跳过，
  // 改过的字由 corrections 统一生效（keptWords 构造时已应用）。
  const pageBreaks = readPageBreaks();
  let pageEntries = null;
  if (pageBreaks) {
    const bySrc = new Map();
    keptWords.forEach((w, wi) => { if (Number.isInteger(w.srcIdx)) bySrc.set(w.srcIdx, wi); });
    pageEntries = [];
    for (const idxs of pageBreaks.lines) {
      const seen = new Set();
      const ws = [];
      for (const si of idxs) {
        const wi = bySrc.get(si);
        if (wi == null || seen.has(wi)) continue;
        seen.add(wi);
        ws.push(keptWords[wi]);
      }
      ws.sort((a, b) => a.start - b.start);
      if (!ws.length) continue;
      pageEntries.push({ text: ws.map(w => w.text).join(''), ws });
    }
    if (pageEntries.length) {
      lineBreakSource = 'page';
      lineMethod = 'review_page_breaks';
      console.log(`🖐️ 分行基准=审核页定版（${pageEntries.length} 行${pageBreaks.jobId ? '，job ' + pageBreaks.jobId : ''}）——不再按语义重算`);
    } else {
      console.warn('⚠️ 页面定版断点全部映射不到保留词，退回 Agent 语义断句');
      pageEntries = null;
    }
  }

  if (pageEntries) {
    lineEntries = pageEntries;
  } else {
    // ── 分行：≤maxLen 的段直接成行；超长段按词界（breakSegment）兜底切 ──
    // 2026-10-23 修复：Agent 断句决策的行不做强制再切（与上方 303 行意图一致）——
    // 之前漏判 usingAgentBreaks，超长 Agent 行被 breakSegment 兜底切分时文本错位
    // （实测丢首字/带下句首字：「今天」→「天」、「不管是」的「不」串进上一行）。
    for (const u of sentenceUnits) {
      if (!u.ws || !u.ws.length) continue;
      if (u.text.length <= maxLen || usingAgentBreaks) { lineEntries.push({ text: u.text, ws: u.ws }); continue; }
      for (const l of breakSegment(u.ws, maxLen)) {
        lineEntries.push({ text: l.text, ws: l.words || [] });
      }
    }
    // 数字+量词粘合（语义优先，不受上限约束）——兜底切分可能产生 "14|年"
    // 页面定版分行不能走这一步：它会把用户手动分开的两行又合并回去。
    for (let i = 0; i < lineEntries.length - 1; i++) {
      const a = lineEntries[i], b = lineEntries[i + 1];
      if (/[0-9]$/.test(a.text) && /^[年月日号岁成%]/.test(b.text)) {
        a.text += b.text; a.ws = (a.ws || []).concat(b.ws || []); lineEntries.splice(i + 1, 1); i--;
      }
    }
    if (!lineBreakSource) {
      if (reviewBasis && reviewGen) {
        // 2026-11-11：按 buildReviewLines 的**实际采信情况**标注，别一律写 agent+punct。
        // 以前 agentOk=false 也记成 agent+punct，回退被藏住，交付汇报看不出「这不是 Agent 断的」。
        lineBreakSource = reviewGen.agentOk
          ? (reviewGen.punctOk ? 'agent+punct' : 'agent')
          : (reviewGen.punctOk ? 'punct' : 'asr');
      } else {
        lineBreakSource = usingAgentBreaks ? 'agent' : (scriptText ? 'punct' : 'asr');
      }
    }
  }
  lineEntries = lineEntries.filter(e => e.ws && e.ws.length);
  console.log(`✂️ 分行(${scriptSource}，${sentenceUnits.length} 段，断点源 ${lineBreakSource}): ${lineEntries.length} 行`);

  // ── cues：每行词集合 → mapToTimeline(finalKeeps) 直出，零近似 ──
  // wordIdxs = 该行覆盖的 words.json 原词下标（2026-11-11）：审核页据此按行预览、
  // 删词/改字后实时更新，并把用户审过的断点原样回灌给出片端。
  const wordIdxsOf = (ws) => [...new Set((ws || []).map(w => w.srcIdx).filter(Number.isInteger))]
    .sort((a, b) => a - b);
  const cues = [];
  for (const le of lineEntries) {
    if (!le.ws.length || !le.text.trim()) continue;
    const mapped = mapToTimeline(le.ws, finalKeeps);
    if (!mapped.length) continue;
    cues.push({ start: mapped[0].start, end: mapped[mapped.length - 1].end,
      text: le.text, wordIdxs: wordIdxsOf(le.ws) });
  }
  // 偏差 cue：说出口但文案没有的片段。
  // 策略（2026-10-13 修订）：字幕以飞书文案为准——
  //   ① 短碎片（<8 词，如语气词「就」/识别残片）不显示：混入文案句会造成「大把时光可以挥霍就」这类错位，
  //      观众对语气停顿无字幕完全可接受；
  //   ② 完整长句（≥8 词，如结尾口头禅 CTA）独立成条，跟随实际音频（观众听到什么显示什么）。
  for (const run of spokenExtraRuns) {
    if (run.length < devMinLen) continue; // 碎片不显示，绝不并入文案字幕
    const rtext = run.map(w => w.text).join('');
    // 2026-11-11：偏差片段超长要按词界切。以前整段一条，实测一条 62 字的字幕条
    // 糊满整屏（口播比文案多说了 128 字，长段独立成 cue 又没切）。
    const pieces = rtext.length <= maxLen
      ? [{ text: rtext, words: run }]
      : breakSegment(run, maxLen);
    for (const pc of pieces) {
      const ws2 = pc.words || run;
      const mapped = mapToTimeline(ws2, finalKeeps);
      if (!mapped.length) continue;
      cues.push({
        start: mapped[0].start, end: mapped[mapped.length - 1].end,
        text: pc.text, dev: true, wordIdxs: wordIdxsOf(ws2),
      });
    }
  }
  cues.sort((a, b) => a.start - b.start);

  // ── 字幕入点校准（2026-11-07：统一到实测语音基准）──
  // 根因：cue.start 直接取 ASR 词级时间戳。火山 seedasr 的词时间是 utterance 内
  // 均匀分配的「假时间戳」，句首词常被分进前导静音（实测 2026-11-07 这条：
  // 53% 字幕早于真实语音 >0.05s、均值 0.11s、最大 0.52s，27% 入点落在静音里，
  // 无一条滞后）；而视频段边界由 compute_keeps 用实测语音段吸附。两套基准不一致，
  // 于是字幕系统性早于声音。
  // 修法：解码【成片音频】（按 keeps 拼接）算 10ms RMS 包络取实测起音上升沿；
  // 入点落在静音/弱音里的 cue 后推到「紧随其后的实测起音 − LEAD」。
  // 只后推不提前；不越过下一条 cue 或自身出点；入点已有可闻语音的不动。
  // 注：不能用 silencedetect 的语音段做这件事——它要求 ≥0.12s 静音才成段，
  // 抓不到 0.05-0.2s 的短提前量（实测只命中 11/120 条，中位 0.075→0.050s）。
  // 开关：SUBTITLE_ONSET_FIX=0 关闭；SUBTITLE_ONSET_LEAD 默认 0.02s（允许字幕略早）；
  //       SUBTITLE_ONSET_DB 默认沿用自适应阈值；SUBTITLE_ONSET_MAX_PUSH 默认 0.6s。
  const ONSET_LEAD = parseFloat(process.env.SUBTITLE_ONSET_LEAD ?? '0.02');
  const MAX_PUSH = parseFloat(process.env.SUBTITLE_ONSET_MAX_PUSH ?? '0.6');
  const onsetFixEnabled = (process.env.SUBTITLE_ONSET_FIX ?? '1') !== '0';
  let cueOnsetFix = { applied: 0, total: cues.length, meanShift: 0, maxShift: 0,
                      lead: ONSET_LEAD, maxPush: MAX_PUSH, method: 'pcm-10ms', skipped: null };
  if (!onsetFixEnabled) {
    cueOnsetFix.skipped = 'SUBTITLE_ONSET_FIX=0';
    console.log(`· 字幕入点校准: 跳过（${cueOnsetFix.skipped}）`);
  } else {
    try {
      const audioPath = path.join(ws, '1_转录', 'audio.mp3');
      const SR = 8000, WIN = 80;                 // 8kHz / 10ms 窗口
      const pcmBuf = require('child_process').execFileSync(
        'ffmpeg', ['-v', 'error', '-i', audioPath, '-f', 's16le', '-ar', String(SR), '-ac', '1', '-'],
        { maxBuffer: 128 * 1024 * 1024 });
      const nSample = Math.floor(pcmBuf.length / 2);
      // 逐 keep 生成【成片时间轴】能量包络：不真拼大数组，坐标按实际窗口数推进
      const env = [];
      let cum = 0;
      for (const k of finalKeeps.slice().sort((a, b) => a.start - b.start)) {
        const s0 = Math.floor(k.start * SR), s1 = Math.min(nSample, Math.ceil(k.end * SR));
        let cnt = 0;
        for (let i = s0; i + WIN <= s1; i += WIN) {
          let acc = 0;
          for (let j = 0; j < WIN; j++) { const v = pcmBuf.readInt16LE((i + j) * 2) / 32768; acc += v * v; }
          env.push({ t: cum + cnt * 0.01, r: Math.sqrt(acc / WIN) });
          cnt++;
        }
        cum += cnt * 0.01;
      }
      const db = parseFloat(process.env.SUBTITLE_ONSET_DB ?? (speechThreshold ?? -38));
      const TH = Math.pow(10, db / 20);
      const onsets = [];
      let prev = false;
      for (const e of env) { const cur = e.r > TH; if (cur && !prev) onsets.push(e.t); prev = cur; }
      const envAt = (t) => {
        let lo = 0, hi = env.length - 1;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (env[mid].t < t) lo = mid + 1; else hi = mid; }
        return env[lo] ? env[lo].r : 0;
      };
      let sum = 0, mx = 0, n = 0;
      for (let i = 0; i < cues.length; i++) {
        const c = cues[i];
        // 入点已有可闻语音 → 不动，避免把字幕推到句中下一个字的起音
        if (Math.max(envAt(c.start), envAt(c.start + 0.01), envAt(c.start + 0.02)) > TH * 0.8) continue;
        const o = onsets.find(x => x >= c.start - 0.01 && x <= c.start + MAX_PUSH);
        if (o == null) continue;
        const ceiling = Math.min(cues[i + 1] ? cues[i + 1].start - 0.05 : Infinity, c.end - 0.12);
        const ns = Math.min(o - ONSET_LEAD, ceiling);
        if (ns > c.start + 0.02 && ns < c.end - 0.05) {
          const shift = ns - c.start;
          c.start = +ns.toFixed(3);
          sum += shift; mx = Math.max(mx, shift); n++;
        }
      }
      cueOnsetFix = { applied: n, total: cues.length, meanShift: n ? +(sum / n).toFixed(3) : 0,
                      maxShift: +mx.toFixed(3), lead: ONSET_LEAD, maxPush: MAX_PUSH,
                      db, threshold: speechThreshold, method: 'pcm-10ms', onsets: onsets.length };
      console.log(`🎯 字幕入点校准: ${n}/${cues.length} 条后推（平均 +${cueOnsetFix.meanShift}s，` +
                  `最大 +${cueOnsetFix.maxShift}s，10ms 包络 ${onsets.length} 个起音 @${db}dB，允许早 ${ONSET_LEAD}s）`);
    } catch (e) {
      cueOnsetFix.skipped = 'pcm 包络失败: ' + String(e.message).slice(0, 80);
      console.warn(`⚠️ 字幕入点校准跳过（${cueOnsetFix.skipped}）`);
    }
  }

  // ── 相邻 cue 时间钳制（2026-10-16 修复渲染层叠字/丢句）──
  // 成因：cue 时间 = 行首词 start ~ 行尾词 end，相邻行的边界词在源时间上
  // 可能交叠（ASR 词边界 + keeps 映射），映射到成片时间轴后边界自然交叠，
  // 渲染时上一句未消失、下一句已出现。
  // 处理：后一条 start 作为前一条 end 的硬上限；被压得过短（<0.05s）的删掉。
  for (let i = 0; i < cues.length - 1; i++) {
    if (cues[i].end > cues[i + 1].start) cues[i].end = cues[i + 1].start;
    if (cues[i].end - cues[i].start < 0.05) { cues.splice(i, 1); i--; }
  }
  // ── 碎片合并（2026-11-09，2026-11-28 收紧）──
  // 成因：切点落在句子内部（「散场了」中间有个停顿被剪掉），字符级对齐后
  // 一行被拆成「散」+「场了就散场了」。字幕是给人读的，不能一个字闪 0.35s。
  // 规则：只并**碎片**——前一条 ≤2 字、或后一条 ≤2 字（且后条很短），
  //       合并后不超过一行上限、前一条不是句末标点 → 合成一条。
  // 2026-11-28 修正：原来「间隙 ≤0.12s 就合」太宽，口播语速快时会把两句完整的话
  // 粘成 15 字长条（实测「那年42岁娃儿还没成年」被粘上「两刀下去」），
  // 用户在剪映里还得手动拆行。改成只按碎片粒度并，语义行原样保留。
  const END_PUNCT = /[。！？…]$/;
  let mergedN = 0;
  // 页面定版分行时不能自动并行：用户刚把两行分开，这里又合回去 = 所见非所得。
  // 时间钳制（上面那段）仍要跑，那只是修时长不动文本。
  if (lineBreakSource !== 'page') {
    for (let i = 0; i < cues.length - 1; i++) {
      const a = cues[i], b = cues[i + 1];
      if ((a.dev ? 1 : 0) !== (b.dev ? 1 : 0)) continue;
      const gap = b.start - a.end;
      const tinyA = a.text.length <= 2 && (a.end - a.start) <= 0.8;
      const tinyB = b.text.length <= 2 && (b.end - b.start) <= 0.8;
      if (!tinyA && !tinyB) continue;
      if (gap > 0.35) continue;
      if (END_PUNCT.test(a.text)) continue;
      if ((a.text + b.text).length > maxLen) continue;
      a.text += b.text;
      a.end = Math.max(a.end, b.end);
      a.wordIdxs = [...new Set([...(a.wordIdxs || []), ...(b.wordIdxs || [])])].sort((x, y) => x - y);
      cues.splice(i + 1, 1);
      mergedN++; i--;
    }
  }
  if (mergedN) console.log(`🧩 碎片合并: ${mergedN} 处（切点落在句中导致的单字/半句）`);

  // ── 用户改过的字必须在字幕里出现（2026-11-09）──
  // 场景：ASR 把「屋、铺子」里的「屋」识别成「无」，Agent 断句又只留了「铺子」，
  // 于是这个字既不在字幕、也不单独成条（偏差碎片 <devMinLen 会被丢掉）。
  // 既然用户手动把它改成「屋」，就不能悄悄吞掉：并进时间上最近的下一句开头
  //（下一句在 0.5s 内才开始）或上一句结尾。
  // 页面定版分行时每行文本直接来自已应用 corrections 的词，改过的字本来就在行里，
  // 不需要（也不允许）再往行首/行尾塞字。
  if (lineBreakSource !== 'page') {
    const fixed = Object.keys(corrections || {}).map(k => ({ ch: String(corrections[k]), idx: Number(k) }))
      .filter(x => x.ch && Number.isFinite(x.idx) && reviewWords[x.idx]);
    let addedN = 0;
    for (const f of fixed) {
      const w0 = reviewWords[f.idx];
      const mapped0 = mapToTimeline([{ start: w0.start, end: w0.end }], finalKeeps);
      if (!mapped0.length) continue;
      const t = mapped0[0].start;
      // 只看「这个时间点附近」有没有这个字——别处出现同字不算（「屋头人」也有屋）
      if (cues.some(c => c.start <= t + 0.35 && c.end >= t - 0.35 && normText(c.text).includes(f.ch))) continue;
      let done = false;
      for (let i = 0; i < cues.length; i++) {
        const c = cues[i];
        if (c.start >= t - 0.05 && c.start - t <= 0.5) { c.text = f.ch + c.text; done = true; break; }
      }
      if (!done) {
        for (let i = cues.length - 1; i >= 0; i--) {
          if (cues[i].end <= t + 0.1) { cues[i].text += f.ch; done = true; break; }
        }
      }
      if (done) addedN++;
    }
    if (addedN) console.log(`✍️ 更正字入字幕: ${addedN} 个（用户手动改过、原流程会被丢）`);
  }

  // 字幕往后填满（2026-10-30）：相邻 cue 之间的保留静音不留空窗——观众看到字幕常驻不闪烁。
  // 成片时间轴上相邻 cue 的间隙一定是保留的停顿（被删内容已被压缩掉），往后填满语义安全。
  // 只往后延、绝不提前；留 10ms 防渲染层相邻叠字；小于 GAP_FILL 的间隙视为自然停顿不动。
  const GAP_FILL = 0.15;
  for (let i = 0; i < cues.length - 1; i++) {
    if (cues[i + 1].start - cues[i].end > GAP_FILL) {
      cues[i].end = Math.max(cues[i].end, cues[i + 1].start - 0.01);
    }
  }
  // dev 结尾句的 end 可能比 keeps 总长多出零点几秒（词映射余量），钳到成片总长
  if (cues.length && cues[cues.length - 1].end > keptTotal)
    cues[cues.length - 1].end = keptTotal;
  if (cues.length && cues[cues.length - 1].end - cues[cues.length - 1].start < 0.05)
    cues.pop();

  console.log(`✅ 最终字幕: ${cues.length} cues（断句源=${scriptSource}，其中跟随实际音频的偏差 cue ${cues.filter(c => c.dev).length} 条）`);

  // ── 文案出入清单（给人工审核 / 步骤5.3 判定参考）──
  if (scriptText && (spokenExtraRuns.length || missedScriptRuns.length)) {
    const report = {
      script: scriptText.slice(0, 60) + (scriptText.length > 60 ? '…' : ''),
      spoken_extra: spokenExtraRuns.map(r => ({          // ② 真实发挥（字幕已跟随音频）③ 口误嫌疑
        text: r.map(w => w.text).join(''),
        start: +r[0].start.toFixed(2), end: +r[r.length - 1].end.toFixed(2),
      })),
      script_missing: missedScriptRuns,                   // 漏说 / ASR 漏识别（未上字幕）
    };
    fs.writeFileSync(path.join(ws, '3_审核', '文案出入.json'), JSON.stringify(report, null, 2));
    const lines = [
      `文案出入清单（断句输入=飞书原文案，识别稿仅作对齐基准）`,
      `文案: ${report.script}`,
      '',
      `【说出口但文案没有】${report.spoken_extra.length} 段 —— 字幕已跟随实际音频；是否属于口误需剪，参考步骤5.3 整句判定`,
      ...report.spoken_extra.map(x => `  ${x.start.toFixed(2)}-${x.end.toFixed(2)}s  「${x.text}」`),
      '',
      `【文案有但没对上音频】${report.script_missing.length} 处 —— 漏说或 ASR 漏识别，未上字幕`,
      ...report.script_missing.map(t => `  「${t}」`),
    ];
    fs.writeFileSync(path.join(ws, '3_审核', '文案出入.txt'), lines.join('\n') + '\n');
    console.log(`📋 文案出入清单 → 3_审核/文案出入.txt`);
  }

  // ── 落盘 srt + json（含 keeps 供草稿端直接消费）──
  const outDir = path.join(ws, '3_审核');
  fs.mkdirSync(outDir, { recursive: true });
  const fmtTime = sec => {
    let ms = Math.max(0, Math.round(sec * 1000));
    const h = Math.floor(ms / 3600000); ms %= 3600000;
    const m = Math.floor(ms / 60000); ms %= 60000;
    const s = Math.floor(ms / 1000); ms %= 1000;
    const p2 = n => String(n).padStart(2, '0'), p3 = n => String(n).padStart(3, '0');
    return `${p2(h)}:${p2(m)}:${p2(s)},${p3(ms)}`;
  };
  const srtText = cues.map((c, i) =>
    `${i + 1}\n${fmtTime(c.start)} --> ${fmtTime(c.end)}\n${c.text}`).join('\n\n') + '\n';
  fs.writeFileSync(path.join(outDir, 'subtitles_final.srt'), srtText);
  fs.writeFileSync(path.join(outDir, 'subtitles_final.json'), JSON.stringify({
    duration, keeps: finalKeeps, delete_words: wordDeleteList,
    lineMethod: 'script_char_align', script_source: scriptSource, cues,
    // 2026-11-11 分行前置：打包脚本据 subBasis 判断要不要按定版文本重导；
    // lineBreakSource 供 QC / 交付汇报追溯「这一版换行是谁定的」。
    subBasis: SUB_BASIS,
    lineBreakSource,
    lineCount: cues.length,
    // 2026-11-11：断句是否降级。true = Agent 的 字幕断句.json 没生效，成片换行是机械切的
    // （punct=按标点 / asr=按字间隙兜底）。打包与交付汇报必须把这件事说出来，不许静默。
    lineBreakDegraded: (lineBreakSource === 'punct' || lineBreakSource === 'asr'),
    // 2026-11-02：把对齐覆盖率落盘。以前只打印在 stdout，交付前「必须 100%」这项
    // 检查只能靠人翻日志，自动化（qc.py）读不到。
    // ASR-only 路径下 coverage 未定义（只在 if(scriptText) 路径定义），用 null 兜底。
    alignCoverage: (typeof coverage !== 'undefined' && coverage !== null && Number.isFinite(coverage)) ? +coverage.toFixed(4) : null,
    alignHit: (typeof align !== 'undefined' && align) ? align.hit || 0 : 0,
    alignTotal: (typeof align !== 'undefined' && align) ? align.total || 0 : 0,
    // 2026-11-28：对齐三分解。字幕文本一律取文案正字，alignExact 只说明 ASR 听清了多少，
    // 不再等价于「字幕合格」；真正会伤片的只有 alignDroppedChars（整段没有被听到）。
    alignExact: (typeof alignExact !== 'undefined' && alignExact !== null) ? alignExact : null,
    alignBorrowed: alignBorrowed || 0,
    alignDroppedChars: alignDropped || 0,
    // 2026-11-07：入点校准统计落盘，qc.py 与人工验收都能读到「字幕是否对齐实测语音」。
    cueOnsetFix,
    // 2026-11-10：审核页遗漏、由文案比对判定的单字校正（留痕，供事后复核）。
    // 空数组 = 字幕文本与审核页定版逐字一致。
    reviewTextFixes,
  }, null, 2));
  console.log(`📄 已写入 ${path.join(outDir, 'subtitles_final.srt')} 与 .json（含 keeps ${finalKeeps.length} 段）`);
})();
