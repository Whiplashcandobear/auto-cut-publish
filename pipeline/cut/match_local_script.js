#!/usr/bin/env node
/**
 * match_local_script.js —— 飞书没匹配到文案时的本地兜底（2026-11-19 新增）
 *
 * 背景：以前飞书多维表格里匹配不到文案就直接降级成 ASR-only，可文案其实常常就躺在
 * 视频旁边的本地文件夹里（.md/.txt/.docx）。本条先把「飞书匹配」做完，失败后到这里，
 * 用 ASR 识别稿去本地文件里找出对应那一篇，命中就照样落盘 1_转录/feishu_script.json，
 * 下游（词级更正 / 文案差异 / Agent 语义决策 / 字幕）整条链路继续按「有文案」模式跑。
 *
 * 只做「找 + 落盘」，不做纠错、不改识别稿。
 *
 * 产物：
 *   1_转录/feishu_script.json        命中时写（结构与飞书版一致，额外带 source:"local"）
 *   1_转录/feishu_match_status.json  状态（ok/reason/本地文件/得分；保留飞书失败原因）
 *   1_转录/本地文案匹配.json          候选清单（前 20 条得分），失败时供 Agent 人工挑
 *
 * 用法:
 *   node match_local_script.js <BASE_DIR/剪口播> \
 *        [--dir <目录> ...] [--file <文件> ...] \
 *        [--max-depth 2] [--min-score 0.45] [--force] [--dry-run] [--quiet]
 *
 * 环境变量：
 *   LOCAL_SCRIPT      直接指定文案文件（最高优先级，命中就用）
 *   LOCAL_SCRIPT_DIR  目录，多个用冒号分隔（追加到 --dir）
 *
 * 退出码：0=命中并落盘 · 1=没找到/不够阈值 · 2=参数或转录稿缺失
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT_DIR = __dirname;
const SKILL_ROOT = path.resolve(SCRIPT_DIR, '..', '..');

// —— 参数 ——
const args = process.argv.slice(2);
let baseDir = null;
const dirs = [], files = [];
let maxDepth = 2, minScore = 0.45, force = false, dryRun = false, quiet = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dir') dirs.push(args[++i]);
  else if (a === '--file') files.push(args[++i]);
  else if (a === '--max-depth') maxDepth = Math.max(0, parseInt(args[++i], 10) || 0);
  else if (a === '--min-score') minScore = parseFloat(args[++i]) || 0.45;
  else if (a === '--force') force = true;
  else if (a === '--dry-run') dryRun = true;
  else if (a === '--quiet') quiet = true;
  else if (!baseDir) baseDir = a;
  else { console.error('未知参数: ' + a); process.exit(2); }
}

if (!baseDir || !fs.existsSync(baseDir)) {
  console.error('用法: node match_local_script.js <BASE_DIR/剪口播> [--dir <目录>] [--file <文件>] [--min-score 0.45] [--force] [--dry-run]');
  process.exit(2);
}
const wsRoot = path.dirname(path.resolve(baseDir));   // 工作区 = 含 剪口播/ 的那层

const wordsFile = path.join(baseDir, '1_转录', 'subtitles_words.json');
const scriptOut = path.join(baseDir, '1_转录', 'feishu_script.json');
const statusOut = path.join(baseDir, '1_转录', 'feishu_match_status.json');
const reportOut = path.join(baseDir, '1_转录', '本地文案匹配.json');

if (!fs.existsSync(wordsFile)) {
  console.error('✗ 找不到转录稿: ' + wordsFile + '（本地文案匹配要先有 ASR 识别稿）');
  process.exit(2);
}
if (fs.existsSync(scriptOut) && !force) {
  console.log('· 已有 feishu_script.json，跳过本地匹配（--force 重找）');
  process.exit(0);
}

// 飞书那一步的失败原因先留着（覆盖状态文件前取一次），便于复盘
let prevStatus = {};
try { prevStatus = JSON.parse(fs.readFileSync(statusOut, 'utf8')) || {}; } catch (e) { prevStatus = {}; }

// —— 工具 ——
function normalize(s) {
  return (s || '').replace(/<br>/gi, '')
    .replace(/[\s\u3000，。、！？；：,.!?;:…—–\-“”‘’"'（）()\[\]【】《》<>~～]/g, '')
    .toLowerCase();
}
function readJson(p, d) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } }

// LCS 长度（滚动数组；a=识别稿，b=候选文本）
function lcsLen(a, b) {
  const n = a.length, m = b.length;
  if (!n || !m) return 0;
  let prev = new Uint16Array(m + 1), cur = new Uint16Array(m + 1);
  for (let i = 0; i < n; i++) {
    const ai = a.charCodeAt(i);
    cur[0] = 0;
    for (let j = 0; j < m; j++) {
      cur[j + 1] = ai === b.charCodeAt(j) ? prev[j] + 1 : Math.max(prev[j + 1], cur[j]);
    }
    const t = prev; prev = cur; cur = t;
  }
  return prev[m];
}

// 读文本：.docx 走 unzip 抽 word/document.xml，其余按 utf-8
function readDocx(file) {
  const unzip = spawnSync('unzip', ['-p', file, 'word/document.xml'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  let xml = unzip.status === 0 ? (unzip.stdout || '') : '';
  if (!xml) {
    const pyScript = 'import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);print(z.read("word/document.xml").decode("utf8","ignore"))';
    for (const py of ['/usr/bin/python3', path.join(SKILL_ROOT, '.venv', 'bin', 'python')]) {
      if (!fs.existsSync(py)) continue;
      const r = spawnSync(py, ['-c', pyScript, file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (r.status === 0 && r.stdout) { xml = r.stdout; break; }
    }
  }
  if (!xml) return '';
  return xml
    .replace(/<w:tab[^>]*\/>/g, '\t')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/\r/g, '');
}

function readText(file) {
  const ext = path.extname(file).toLowerCase();
  try {
    if (ext === '.docx') { return readDocx(file); }
    if (ext === '.doc') { return ''; }            // 老式二进制 .doc 读不了，明确跳过
    const buf = fs.readFileSync(file);
    if (buf.length > 4 * 1024 * 1024) return ''; // 超过 4MB 不像是口播文案
    const s = buf.toString('utf8');
    if (s.includes('\u0000')) return '';          // 二进制垃圾
    return s.replace(/\r\n?/g, '\n');
  } catch (e) { return ''; }
}

const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '剪口播', '1_转录', '2_分析', '3_审核',
  '4_发布包', '素材', 'bgm', 'deploy', '.venv', '.sessions', 'agents', 'transcribe', 'vendor']);
const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.text', '.docx']);

function walk(dir, depth, out) {
  if (depth > maxDepth) return;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const name = e.name;
    if (name.startsWith('.') || name.startsWith('~$')) continue;
    const p = path.join(dir, name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      walk(p, depth + 1, out);
    } else if (e.isFile()) {
      if (TEXT_EXT.has(path.extname(name).toLowerCase())) out.push(p);
    }
  }
}

// 把一份文本切成候选段：Markdown 标题段 / 段落窗口 / 整篇
function splitBlocks(text, file) {
  const lines = text.split('\n');
  const blocks = [];
  const base = path.basename(file, path.extname(file));
  const headingIdx = lines.map((l, i) => (/^#{1,6}\s+/.test(l) ? i : -1)).filter(i => i >= 0);

  if (headingIdx.length) {
    for (let k = 0; k < headingIdx.length; k++) {
      const from = headingIdx[k], to = (k + 1 < headingIdx.length ? headingIdx[k + 1] : lines.length);
      const title = lines[from].replace(/^#{1,6}\s+/, '').trim();
      const body = lines.slice(from + 1, to).join('\n').trim();
      if (normalize(body).length >= 40) blocks.push({ title: cleanStem(title) || cleanStem(base), text: body });
    }
  }

  // 段落窗口（无标题 / 标题没切好的长文，按 ~1600 字合并相邻段落）
  const paras = text.split(/\n{2,}/).map(s => s.trim()).filter(Boolean);
  if (paras.length > 1) {
    let buf = [], len = 0;
    const flush = () => {
      const t = buf.join('\n\n').trim();
      if (normalize(t).length >= 40) blocks.push({ title: cleanStem(base), text: t });
      buf = []; len = 0;
    };
    for (const p of paras) {
      buf.push(p); len += normalize(p).length;
      if (len >= 1600) flush();
    }
    flush();
  }

  const whole = text.trim();
  if (normalize(whole).length >= 40) blocks.push({ title: cleanStem(base), text: whole });
  return blocks;
}

function cleanStem(s) {
  return (s || '')
    .replace(/^[（(【\[]?\s*[0-9一二三四五六七八九十百]+\s*[)）】\]]?[、.．:：)\s-]+/g, '')   // 去掉「一、」「03.」「(2)」
    .replace(/\b(19|20)\d{2}[.\-年]?\d{0,2}[.\-月]?\d{0,2}日?\b/g, '')
    .replace(/\s*(文案|逐字稿|口播稿|脚本|稿子|定稿|终稿|final)\s*/gi, ' ')
    .replace(/[_—]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// 文件名亲和度：文件名和视频名有共同词 → 小加分（只作 tie-break，不足以单独造命中）
function affinity(file, videoStem) {
  const f = normalize(path.basename(file, path.extname(file)));
  const v = normalize(videoStem || '');
  if (!f || !v) return 0;
  if (f.includes(v) || v.includes(f)) return 1;
  let hit = 0;
  for (let i = 0; i + 1 < v.length; i++) if (f.includes(v.slice(i, i + 2))) hit++;
  return Math.min(1, hit / Math.max(1, v.length - 1));
}

// —— 1. 识别稿 ——
const words = readJson(wordsFile, null);
if (!Array.isArray(words)) { console.error('✗ 转录稿格式不对: ' + wordsFile); process.exit(2); }
let asr = '';
for (const w of words) { if (w.isGap) continue; asr += (w.text || ''); }
const asrNorm = normalize(asr);
if (!asrNorm.length) { console.error('✗ 识别稿为空，无法匹配本地文案'); process.exit(2); }
const T = asrNorm.length;

// —— 2. 收集文件 ——
const roots = [];
const addRoot = (d) => {
  if (!d) return;
  let abs;
  try { abs = fs.realpathSync(path.resolve(d)); } catch (e) { return; }
  try { if (!fs.statSync(abs).isDirectory()) return; } catch (e) { return; }
  if (!roots.includes(abs)) roots.push(abs);
};
for (const d of dirs) addRoot(d);
for (const d of String(process.env.LOCAL_SCRIPT_DIR || '').split(':')) addRoot(d);
// 默认只扫工作区本身（里面只有 素材/剪口播，不会误抓别人的稿子）；
// 「视频所在文件夹 / 当前目录」由调用方（run_cut.sh）用 --dir 显式传，避免隐式扫到无关稿子。
addRoot(wsRoot);

const explicit = [];
if (process.env.LOCAL_SCRIPT) explicit.push(path.resolve(process.env.LOCAL_SCRIPT));
for (const f of files) explicit.push(path.resolve(f));
for (const f of explicit) {
  if (!fs.existsSync(f)) console.error('⚠️ 指定的文案文件不存在: ' + f);
}

const scanList = [];
for (const f of explicit) if (fs.existsSync(f)) scanList.push(f);
// 明确钉死了文案文件（LOCAL_SCRIPT / --file，且没另给目录）时不再扫目录，尊重人工指定
const pinnedOnly = explicit.length > 0 && dirs.length === 0 && !process.env.LOCAL_SCRIPT_DIR;
if (!pinnedOnly) {
  const found = [];
  for (const r of roots) walk(r, 0, found);
  for (const f of found) if (!scanList.includes(f)) scanList.push(f);
}

if (!quiet) {
  console.log('· 本地文案搜索目录: ' + roots.map(r => r.replace(process.env.HOME || '~', '~')).join(' | '));
  console.log('· 候选文件: ' + scanList.length + ' 个（.txt/.md/.docx，深度 ≤' + maxDepth + '）');
}

// —— 3. 打分 ——
// 覆盖率 = 识别稿被这篇文本解释了多少（LCS / 识别稿字数）；
// 长度惩罚 = 文本远超识别稿（多半是把好几篇文案存成一个文件）时按比例折。
// 于是「整篇多稿文件」不会因为包含识别稿而拿满分，真正那一篇才拿高分。
const videoStem = (() => {
  const st = readJson(path.join(wsRoot, 'state.json'), {}) || {};
  if (st.video) {
    const b = path.basename(String(st.video));
    const stem = b.replace(/\.[^.]+$/, '');
    if (stem) return stem;
  }
  // state.json 还没写时从工作区目录名回推：<YYYY-MM-DD_HH-MM>_<视频名>
  const parts = path.basename(wsRoot).split('_');
  return parts.length > 2 ? parts.slice(2).join('_') : '';
})();

const cands = [];
for (const file of scanList) {
  const text = readText(file);
  if (!text || !text.trim()) {
    if (path.extname(file).toLowerCase() === '.doc') console.log('· 跳过 .doc（老式二进制格式，请另存为 .docx/.txt）: ' + file);
    continue;
  }
  for (const b of splitBlocks(text, file)) {
    const bn = normalize(b.text);
    if (bn.length < 40) continue;
    const L = lcsLen(asrNorm, bn);
    if (!L) continue;
    const cov = L / T;
    const penalty = bn.length <= 1.6 * T ? 1 : (1.6 * T) / bn.length;
    const aff = affinity(file, videoStem);
    const score = cov * penalty + 0.05 * aff * cov;   // 亲和度只做微调
    cands.push({ file, title: b.title, block: b.title, chars: bn.length, cov, penalty, aff,
                 score, text: b.text, norm: bn });
  }
}

cands.sort((x, y) => y.score - x.score);

// 同一篇文案的多个切法（标题段 / 段落窗口 / 整篇）、或同一篇存了两份副本，
// 文本几乎一样 → 只算同一个来源，不算「歧义」，也不在报告里重复刷屏。
function simText(a, b) {
  const n = Math.min(a.length, b.length);
  return n ? lcsLen(a, b) / n : 0;
}
function dedupe(list, thr) {
  const keep = [];
  for (const c of list) {
    if (keep.some(k => simText(k.norm, c.norm) >= thr)) continue;
    keep.push(c);
  }
  return keep;
}

// 报告清单：按得分降序，文本几乎一样的（同一篇的不同切法 / 同一篇的副本）只留最高分那条
const reportCands = dedupe(cands, 0.96);

const report = {
  at: new Date().toISOString(),
  asr_chars: T,
  video_stem: videoStem || null,
  searched_roots: roots,
  scanned_files: scanList.length,
  min_score: minScore,
  prev_status_reason: prevStatus.reason || null,
  candidates: reportCands.slice(0, 20).map(c => ({
    file: c.file, title: c.title, chars: c.chars,
    score: Number(c.score.toFixed(3)),
    transcript_coverage: Number(c.cov.toFixed(3)),
    length_penalty: Number(c.penalty.toFixed(3)),
    filename_affinity: Number(c.aff.toFixed(3)),
    preview: c.text.replace(/\s+/g, ' ').slice(0, 80),
  })),
};

function writeReport(extra) {
  try {
    fs.writeFileSync(reportOut, JSON.stringify(Object.assign(report, extra || {}), null, 2));
  } catch (e) { /* 报告写不了不影响主流程 */ }
}
function writeStatus(obj) {
  try {
    fs.writeFileSync(statusOut, JSON.stringify(Object.assign({ at: new Date().toISOString() }, obj), null, 2));
  } catch (e) { /* 同上 */ }
}

// —— 4. 裁决：阈值 + 与「另一篇不同文案」拉开差距 ——
const top = reportCands[0];
const rival = reportCands[1];       // reportCands 已去掉同一篇的重复切法
const margin = top ? top.score - (rival ? rival.score : 0) : 0;
const ambiguous = top && top.score >= minScore && top.score < 0.75 && margin < 0.10;

if (!top || top.score < minScore || ambiguous) {
  writeReport({ result: 'no_match', reason: !top ? 'no_candidates'
    : (ambiguous ? 'ambiguous' : 'below_threshold'),
    top_score: top ? Number(top.score.toFixed(3)) : 0, margin: Number(margin.toFixed(3)) });
  writeStatus({ ok: false, reason: 'local_no_match', scriptSource: 'asr-only',
    message: !top ? '本地没找到任何可用文案文件'
      : (ambiguous ? `本地有两篇以上文案都像（最高 ${(top.score * 100).toFixed(0)}%，与次高只差 ${(margin * 100).toFixed(0)}%），不敢自动选`
        : `本地文案最高分 ${(top.score * 100).toFixed(0)}% < 阈值 ${(minScore * 100).toFixed(0)}%`),
    top_candidate: top ? { file: top.file, score: Number(top.score.toFixed(3)) } : null,
    prev_status_reason: prevStatus.reason || null });
  console.error('⚠️ ' + (!top ? '本地没找到任何可用文案文件'
    : (ambiguous ? '本地候选有歧义（前两名太接近），未自动采用'
      : `本地文案最高分 ${(top.score * 100).toFixed(0)}% 低于阈值 ${(minScore * 100).toFixed(0)}%`)));
  if (reportCands.length) {
    console.error('   前 5 候选：');
    for (const c of reportCands.slice(0, 5)) {
      console.error(`   - ${(c.score * 100).toFixed(0)}%  ${c.file}${c.block !== path.basename(c.file, path.extname(c.file)) ? ' · ' + c.block : ''}`);
    }
    console.error('   → 人工确认后可用 --file <文案文件> --force 直接指定');
  }
  console.error('   候选清单已写: ' + reportOut);
  process.exit(1);
}

if (dryRun) {
  console.log('[dry-run] 命中: ' + top.file + (top.block ? ' · ' + top.block : ''));
  console.log('[dry-run] 得分 ' + (top.score * 100).toFixed(0) + '% / 识别稿 ' + T + ' 字 / 文案 ' + top.chars + ' 字');
  process.exit(0);
}

// —— 5. 落盘（结构与飞书版一致，下游无感）——
const scriptText = top.text.trim();
const result = {
  matched: true,
  source: 'local',
  record_id: null,
  match_score: Number(top.score.toFixed(3)),
  script: scriptText,
  title: top.title || cleanStem(path.basename(top.file)),
  candidateTitles: '',
  coverTitle: '',
  local_path: top.file,
  local_block: top.block || null,
  asr_chars: T,
  script_chars: normalize(scriptText).length,
  prev_status_reason: prevStatus.reason || null,
  resolved_at: new Date().toISOString(),
};
fs.writeFileSync(scriptOut, JSON.stringify(result, null, 2));
writeReport({ result: 'matched', chosen: { file: top.file, block: top.block, score: result.match_score } });
const confidence = top.score >= 0.7 ? 'high' : (top.score >= 0.55 ? 'medium' : 'low');
writeStatus({ ok: true, reason: 'local_match', scriptSource: 'local',
  localPath: top.file, block: top.block || null,
  matchScore: result.match_score, confidence,
  scriptChars: result.script_chars,
  title: result.title,
  prev_status_reason: prevStatus.reason || null });

console.log('✅ 本地文案已命中 → ' + scriptOut);
console.log('   文件: ' + top.file + (top.block ? ' · ' + top.block : ''));
console.log('   得分: ' + (top.score * 100).toFixed(0) + '%（识别稿覆盖 ' + (top.cov * 100).toFixed(0)
  + '%，长度惩罚 ×' + top.penalty.toFixed(2) + '）｜文案 ' + result.script_chars + ' 字 / 识别稿 ' + T + ' 字');
if (top.title && top.title !== cleanStem(path.basename(top.file))) console.log('   标题: ' + top.title);
if (top.score < 0.6) {
  console.warn('⚠️ 得分偏低（<60%）：建议人工核对一眼是不是这条视频的稿子；不对就 --file 指定后 --force 重跑');
}
