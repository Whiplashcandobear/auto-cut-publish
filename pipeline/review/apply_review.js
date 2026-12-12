#!/usr/bin/env node
/**
 * apply_review.js —— M4 回灌：手机审核状态 → 成片
 *
 * 输入：服务器上的 review_state.json（页面自动保存）+ 本地工作区
 * 输出：3_审核/subtitles_final.json（定稿 keeps + 重排 cues）
 *       → run_cut.sh（KEEPS_OVERRIDE=1）→ 成片项目 → finalize_concat.py → 4_发布包/<成片>_4K.mp4
 *       → 3_审核/review_state.json（归档）· 3_审核/review_summary.md · ledger · 内容卡 · 服务器 complete
 *
 * 用法:
 *   node apply_review.js [--job <jobId>] [--ws <剪口播路径>] [--state <state.json>]
 *                        [--server <http://127.0.0.1:8793>] [--video <源视频>]
 *                        [--content-card <md>] [--admin-token <token>]
 *                        [--dry-run] [--no-render] [--reuse-render] [--force] [--json]
 *
 * 退出码: 0 成功 · 2 前置校验不通过（不该回灌）· 3 执行失败
 *
 * ── 关键约定（与需求文档 4.4 一致，改动前先读）──────────────────
 * 1. keeps 优先取 state.finalCuts（用户在页面上看到的最终结果），
 *    缺失/非法时才用 finalSelected+keptGaps+manualCuts+edgeOverrides 重算。
 *    两者都算一遍做交叉校验：偏差 >0.1s 记 warning（说明页面与服务端算法漂移）。
 * 2. finalCuts === []（空数组）视为「被删空了」，拒绝回灌（文档 4.3 硬约束）。
 * 3. 回灌**不跑** review_boundaries：它会二次挪动用户手调过的边界。
 *    对应 run_cut.sh 的 KEEPS_OVERRIDE=1 分支。
 * 4. 所有被修改的源文件先备份为 <file>.bak-<YYYYMMDD-HHMMSS>，失败可原地回退。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

// ── 常量 ────────────────────────────────────────────────
const SKILL_ROOT = path.resolve(__dirname, '..', '..');           // 口播自动剪辑发布
const EXPORT_JS = path.join(SKILL_ROOT, 'transcribe', 'scripts', 'export_final_subtitles.js');
const RUN_CUT = path.join(SKILL_ROOT, 'pipeline', 'run_cut.sh');
const FINALIZE = path.join(SKILL_ROOT, 'pipeline', 'render', 'finalize_concat.py');
const VERIFY_OUTPUT = path.join(SKILL_ROOT, 'pipeline', 'review', 'verify_render_output.py');
const COMPUTE_KEEPS = path.join(SKILL_ROOT, 'transcribe', 'scripts', 'lib', 'compute_keeps.js');

const LEDGER = path.join(os.homedir(), '.koubo', 'review_jobs.json');
const ADMIN_TOKEN_FILE = path.join(os.homedir(), '.koubo', 'koubo_admin_token');
const CONTENT_CARD_DIR = path.join(os.homedir(), 'Documents', 'koubo', '内容卡');

// 句头/句尾默认余量，必须与 compute_keeps.js 的 DEFAULTS.padFrames 一致（0.2s ≈ 6 帧）
const PAD_DEFAULT = 0.2;
const DEFAULT_SERVER = 'http://127.0.0.1:8793';
const MIN_KEEP_SEC = 0.015;    // 单段短于此视为噪音（实测合法最短 0.04s，别调到 0.05）
const MIN_TOTAL_SEC = 3;       // 总长短于此视为「几乎删空」
const XCHECK_TOL = 0.1;        // finalCuts 与重算结果的允许偏差（秒）

const CK = require(COMPUTE_KEEPS);
// BGM 曲库（2026-11-09）：页面选的 id → bgm/library/<id>.mp3
const BGM = require(path.join(SKILL_ROOT, 'pipeline', 'bgm', 'bgm_lib.js'));
// 实测语音图（2026-11-01）：与 build_review_bundle / 页面同源，1.5/1.8 细图路径的输入
const SPEECH_DETECT = path.join(SKILL_ROOT, 'transcribe', 'scripts', 'lib', 'speech_detect.js');

// ── 小工具 ──────────────────────────────────────────────
function log(...a) { console.log(...a); }
function warn(...a) { console.warn('⚠️', ...a); }
const warnings = [];

function fail(msg, code = 3) {
  console.error('❌', msg);
  process.exit(code);
}

function readJSON(p, fb) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fb; }
}

function writeJSON(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function pad2(n) { return String(n).padStart(2, '0'); }

function stamp(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-` +
    `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function isoCst(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  return t.toISOString().replace('Z', '+08:00');
}

function fmt(t) {
  const s = Math.max(0, Number(t) || 0);
  return `${Math.floor(s / 60)}:${pad2(Math.round(s % 60))}`;
}

const round3 = x => Math.round(x * 1000) / 1000;

/** 备份文件（存在才备），返回备份路径或 null */
function backupFile(p) {
  if (!fs.existsSync(p)) return null;
  const b = `${p}.bak-${stamp()}`;
  fs.copyFileSync(p, b);
  return b;
}

// 2026-11-09 根因修复：watcher 是常驻进程，它的 PATH 里没有 node / ffprobe
// （分别在 ~/.workbuddy/binaries、/opt/homebrew/bin）。裸命令 spawn 直接 ENOENT，
// 而旧 run() 把 error 吞掉只回 ok:false → 日志只有「export_final_subtitles.js
// --keeps-override 失败」，11-04 和 11-09 两次出片都栽在同一处。
// 一律用绝对路径，并把启动错误明确打印出来。
function resolveBin(name, candidates) {
  for (const p of candidates || []) {
    try { if (fs.existsSync(p)) return p; } catch (e) { /* 继续找 */ }
  }
  return name;
}
const NODE_BIN = process.execPath;                     // 当前 node 的绝对路径
const BASH_BIN = resolveBin('bash', ['/bin/bash', '/usr/bin/bash']);
const FFPROBE_BIN = resolveBin('ffprobe',
  ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', '/usr/bin/ffprobe']);

// run_cut.sh 内部还有多处裸 `node` / `ffmpeg` / `ffprobe` / `lark-cli`，
// 光把本脚本的命令换成绝对路径不够——整条子进程链都要拿得到完整 PATH。
// （11-09 第二次失败：run_cut.sh:162 / 299 `node: command not found`）
const SUB_ENV = Object.assign({}, process.env, {
  PATH: [
    path.dirname(process.execPath),            // node
    '/opt/homebrew/bin', '/usr/local/bin',     // ffmpeg / ffprobe
    '/usr/bin', '/bin', '/usr/sbin', '/sbin',
    process.env.PATH || ''
  ].join(path.delimiter),
  // 出片字幕以**审核页定版文本**为准，不是飞书文案。
  // 2026-11-11 改口径：分行断句已前置到审核页（用户逐行审、还能合并／拆分），
  // 出片按 3_审核/页面断句定版.json 原样执行；文本与分行都必须与页面所见一致。
  KOUBO_SUB_BASIS: process.env.KOUBO_SUB_BASIS || 'review',
});

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', env: SUB_ENV, ...opts });
  if (r.error) {
    console.error(`❌ 无法启动 ${cmd}: ${r.error.message}`);
    return { ok: false, error: r.error.message };
  }
  return { ok: r.status === 0, status: r.status };
}

function runCapture(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: SUB_ENV, ...opts });
  return {
    ok: !r.error && r.status === 0,
    status: r.status,
    out: (r.stdout || '') + (r.stderr || ''),
    stdout: r.stdout || '',
  };
}

/**
 * 跑长任务并把输出**实时写进日志文件**（不缓冲在内存里）。
 * 渲染一步 5~15 分钟，spawnSync 缓冲会让调用方 10 分钟看不到任何输出、误判卡死。
 */
function runTee(cmd, args, logPath, opts = {}) {
  const append = !!opts.append;
  const spawnOpts = Object.assign({}, opts);
  delete spawnOpts.append;
  const fd = fs.openSync(logPath, append ? 'a' : 'w');
  try {
    const r = spawnSync(cmd, args, Object.assign({ stdio: ['ignore', fd, fd], env: SUB_ENV }, spawnOpts));
    return {
      ok: !r.error && r.status === 0,
      status: r.status,
      error: r.error ? r.error.message : null,
      out: (() => { try { return fs.readFileSync(logPath, 'utf8'); } catch (e) { return ''; } })(),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function tailLines(text, n) {
  const ls = String(text || '').trimEnd().split('\n');
  return ls.slice(-n).join('\n');
}

// ── 参数 ────────────────────────────────────────────────
function parseArgs(argv) {
  const o = {
    job: '', ws: '', state: '', server: process.env.REVIEW_BASE || DEFAULT_SERVER,
    video: '', contentCard: '', adminToken: process.env.KOUBO_ADMIN_TOKEN || '',
    dryRun: false, render: true, force: false, json: false, reuseRender: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--job': o.job = next() || ''; break;
      case '--ws': o.ws = next() || ''; break;
      case '--state': o.state = next() || ''; break;
      case '--server': o.server = (next() || '').replace(/\/+$/, ''); break;
      case '--video': o.video = next() || ''; break;
      case '--content-card': o.contentCard = next() || ''; break;
      case '--admin-token': o.adminToken = next() || ''; break;
      case '--dry-run': o.dryRun = true; break;
      case '--no-render': o.render = false; break;
      case '--reuse-render': o.reuseRender = true; break;
      case '--force': o.force = true; break;
      case '--json': o.json = true; break;
      case '-h': case '--help': usage(0); break;
      default:
        if (a.startsWith('-')) fail(`未知参数: ${a}`);
    }
  }
  return o;
}

function usage(code) {
  const head = fs.readFileSync(__filename, 'utf8').split('*/')[0]
    .replace(/^\/\*\*?/, '').replace(/^\s*\* ?/gm, '');
  console.log(head.trim());
  process.exit(code);
}

// ── ledger ──────────────────────────────────────────────
function readLedger() {
  const a = readJSON(LEDGER, []);
  return Array.isArray(a) ? a : [];
}

function writeLedger(arr) {
  fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
  writeJSON(LEDGER, arr);
}

function patchLedger(jobId, patch) {
  const arr = readLedger();
  const i = arr.findIndex(x => x.jobId === jobId);
  if (i < 0) { arr.push(Object.assign({ jobId }, patch)); }
  else { arr[i] = Object.assign({}, arr[i], patch); }
  writeLedger(arr);
}

function pickJob(o) {
  const arr = readLedger();
  if (o.job) {
    const e = arr.find(x => x.jobId === o.job)
      || arr.find(x => String(x.jobId || '').endsWith(o.job));
    if (e) return e;
    // 离线 / 手动回灌：给了 --ws 就允许脱离 ledger 直接处理
    if (o.ws) {
      warn(`ledger 里没有 ${o.job}，按 --ws 直接处理（仅在 --state 或 --ws 场景下合法）`);
      return { jobId: o.job, localWs: o.ws, status: 'pending', url: '' };
    }
    fail(`ledger 里找不到 jobId=${o.job}（${LEDGER}）`, 2);
  }
  const cand = arr.filter(x => x.status !== 'rendered')
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  if (!cand.length) fail('ledger 里没有未完成的审核任务（用 --job 指定或先跑 build_review_bundle --upload）', 2);
  return cand[0];
}

// ── HTTP ────────────────────────────────────────────────
async function httpJSON(url, opt = {}, timeoutMs = 20000) {
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), timeoutMs);
  // 硬超时：undici 偶发在网络抖动后假死（AbortController 不传播，TCP 停在 CLOSE_WAIT），
  // fetch 永不 resolve。race 到点强制 reject，靠外层 fail()/重试兜底，进程不再挂死。
  const hard = new Promise((_, rej) => setTimeout(() => rej(new Error('hard-timeout ' + timeoutMs + 'ms')), timeoutMs + 5000));
  try {
    const hdrs = Object.assign({ Connection: 'close' }, (opt && opt.headers) || {});
    const r = await Promise.race([fetch(url, Object.assign({ signal: ac.signal, headers: hdrs }, opt)), hard]);
    const text = await Promise.race([r.text(), hard]);
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* 非 JSON */ }
    return { status: r.status, json, text };
  } finally {
    clearTimeout(to);
  }
}

// ── 状态 ────────────────────────────────────────────────
async function loadState(entry, o) {
  if (o.state) {
    const st = readJSON(o.state, null);
    if (!st) fail(`--state 文件读不了: ${o.state}`, 2);
    log(`📄 状态来源：本地文件 ${o.state}`);
    return st;
  }
  if (!entry || !entry.url) fail('没有审核链接（ledger 缺 url），用 --state 指定状态文件', 2);
  let u;
  try { u = new URL(entry.url); } catch (e) { fail(`ledger 里的 url 不合法: ${entry.url}`, 2); }
  const token = u.searchParams.get('k');
  if (!token) fail('ledger 的 url 里没有 ?k= token', 2);
  const base = (o.server || `${u.protocol}//${u.host}`).replace(/\/+$/, '');
  const jobId = entry.jobId || u.pathname.split('/')[2];
  const url = `${base}/r/${encodeURIComponent(jobId)}/api/state?k=${encodeURIComponent(token)}`;
  log(`📡 拉取状态：${base}/r/${jobId}/api/state`);
  // 网络抖动（Wi-Fi 切换/代理切换）是瞬时的：拉状态失败先重试，别直接放弃
  let r = null, lastErr = null;
  for (let i = 0; i < 3; i++) {
    try { r = await httpJSON(url); lastErr = null; break; }
    catch (e) { lastErr = e; log(`   拉状态失败（第 ${i + 1} 次）：${e.message}，稍后重试`); await new Promise(s => setTimeout(s, i === 0 ? 3000 : 8000)); }
  }
  if (lastErr) fail(`拉取状态失败（网络，已重试 3 次）: ${lastErr.message}`, 3);
  if (r.status === 404) fail('服务器 404：jobId 或 token 不对（链接过期/包已被清理）', 2);
  if (r.status !== 200 || !r.json) fail(`拉取状态失败：HTTP ${r.status} ${String(r.text || '').slice(0, 120)}`, 3);
  return r.json;
}

// ── keeps：取值与校验 ───────────────────────────────────
function toPair(k) {
  if (Array.isArray(k) && k.length >= 2) return { start: Number(k[0]), end: Number(k[1]) };
  if (k && typeof k === 'object') return { start: Number(k.start), end: Number(k.end) };
  return null;
}

function normKeeps(list) {
  return (Array.isArray(list) ? list : [])
    .map(toPair).filter(Boolean)
    .filter(k => Number.isFinite(k.start) && Number.isFinite(k.end))
    .map(k => ({ start: round3(k.start), end: round3(k.end) }))
    .sort((a, b) => a.start - b.start);
}

function keepTotal(keeps) {
  return (keeps || []).reduce((a, k) => a + (k.end - k.start), 0);
}

/** 返回错误说明（字符串）或 null 表示合法 */
function validateKeeps(keeps, duration) {
  if (!Array.isArray(keeps) || !keeps.length) return '空';
  let prevEnd = -1;
  let total = 0;
  for (const k of keeps) {
    if (k.start < 0 || k.end <= k.start) return `非法区间 ${k.start}~${k.end}`;
    if (k.end - k.start < MIN_KEEP_SEC) return `段过短 ${k.start}~${k.end}`;
    if (k.start < prevEnd - 0.002) return `段重叠/乱序 @${k.start}`;
    if (duration && k.end > duration + 0.5) return `超出源时长 @${k.end} > ${duration}`;
    prevEnd = k.end;
    total += k.end - k.start;
  }
  if (total < MIN_TOTAL_SEC) return `总长过短 ${total.toFixed(1)}s`;
  if (duration && total > duration + 0.001) return '总长超过源时长';
  return null;
}

function durationOf(ws, words) {
  const sf = readJSON(path.join(ws, '3_审核', 'subtitles_final.json'), null);
  if (sf && Number.isFinite(sf.duration) && sf.duration > 0) return sf.duration;
  const audio = path.join(ws, '3_审核', 'audio.mp3');
  if (fs.existsSync(audio)) {
    const r = runCapture('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=nw=1:nk=1', audio]);
    const v = parseFloat(r.stdout.trim());
    if (Number.isFinite(v) && v > 0) return round3(v);
  }
  const w = words || readJSON(path.join(ws, '1_转录', 'subtitles_words.json'), []) || [];
  const last = w.filter(x => !x.isGap && Number.isFinite(x.end)).pop();
  if (last) return round3(last.end);
  fail('算不出源时长（缺 3_审核/subtitles_final.json、audio.mp3、subtitles_words.json）', 2);
}

/**
 * 与页面 deleteRanges() 逐行对齐的重算：
 * 词删除 → 连续 run（未标记 gap 桥接）→ 手切静音 → edgeOverrides 按 origCenter 就近修正
 */
function computeKeepsFromState(state, ws) {
  const words = readJSON(path.join(ws, '1_转录', 'subtitles_words.json'), []) || [];
  const silence = readJSON(path.join(ws, '3_审核', 'silence_periods.json'), []) || [];
  if (!words.length) fail(`缺 1_转录/subtitles_words.json：${ws}`, 2);
  const dur = durationOf(ws, words);
  const del = new Set((state.finalSelected || []).map(Number));

  const runs = [];
  let rs = -1, re = -1;
  const flush = () => { if (rs >= 0) { runs.push({ s: rs, e: re }); rs = re = -1; } };
  // 与页面 wordDeleteRuns 一致：**不桥接未标记的 gap**。
  // gap 不在 finalSelected = 用户点了「留」，必须在它这里断开，
  // 否则前后两个删除段会把它连起来吞掉，「留」就等于没点。
  for (let i = 0; i < words.length; i++) {
    if (del.has(i)) { if (rs < 0) rs = i; re = i; }
    else flush();
  }
  flush();

  const out = runs
    .filter(r => words[r.s] && words[r.e])
    .map(r => ({
      start: words[r.s].start, end: words[r.e].end,
      origCenter: +(((words[r.s].start + words[r.e].end) / 2).toFixed(3)),
    }));
  (state.manualCuts || []).forEach(idx => {
    const sp = silence[idx];
    if (!sp) return;
    out.push({ start: sp.start, end: sp.end, origCenter: +(((sp.start + sp.end) / 2).toFixed(3)) });
  });
  (state.edgeOverrides || []).forEach(o => {
    let best = null, bestD = 1e9;
    out.forEach(r => {
      const d = Math.abs(((r.start + r.end) / 2) - Number(o.origCenter));
      if (d < bestD) { bestD = d; best = r; }
    });
    if (best && bestD < 0.08) {
      best.start = Math.max(0, Math.min(Number(o.start), best.end - 0.02));
      best.end = Math.min(dur, Math.max(Number(o.end), best.start + 0.02));
    }
  });
  out.sort((a, b) => a.start - b.start);

  const opts = state.opts || {};
  const padStart = Number.isFinite(opts.padStart) ? opts.padStart : PAD_DEFAULT;
  const padEnd = Number.isFinite(opts.padEnd) ? opts.padEnd : PAD_DEFAULT;
  // keptGaps（页面「留」）→ excludedGaps：算法不对它做内部二次切，吸附切点也不落进它。
  // compute_keeps.js 本来就支持，v1 只是没人喂；下标与 silence_periods.json 对齐。
  const excludedGaps = (state.keptGaps || [])
    .map(i => silence[Number(i)])
    .filter(Boolean);
  // 逐字稿里被点成「留」的 gap 词（已从 finalSelected 摘出来）：按它自己的时间区间
  // 一并排除，否则 0.6s 停顿虽断开了删除段，仍会被当成「保留段内部长静音」二次切掉。
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.isGap && !del.has(i)) excludedGaps.push({ start: w.start, end: w.end });
  }
  // 与页面同参（2026-11-01）：页面传 deletedWordIdx + 实测语音图（1.5 语音扩展/1.8 起音校正
  // 的输入），服务端此前只传 3 个基础参数 → 1.5/1.6/1.8 在渲染端从未生效（10-30「偏差 0.20s」
  // 漂移警告的根源之一）。audio.mp3 在 1_转录（转录产物），与 build_review_bundle 读同一份。
  let speechSegments = null, fineSpeechSegments = null;
  try {
    const audioPath = path.join(ws, '1_转录', 'audio.mp3');
    if (fs.existsSync(audioPath)) {
      const SD = require(SPEECH_DETECT);
      const sd = SD.detectSpeechSegments(audioPath, silence, dur);
      if (sd) {
        speechSegments = sd.speechSegments;
        fineSpeechSegments = sd.fineSpeechSegments || [];
        log(`   实测语音图 ${speechSegments.length} 段 / 细图 ${fineSpeechSegments.length} 段`);
      }
    }
  } catch (e) { warn('实测语音图计算失败（退回静音反推）:', e.message); }
  const keeps = CK.computeFinalKeeps(out.map(r => ({ start: r.start, end: r.end })), silence, dur,
    { words, padStart, padEnd, excludedGaps,
      deletedWordIdx: [...del], speechSegments, fineSpeechSegments }) || [];
  return { keeps: normKeeps(keeps), ranges: out.length, duration: dur, words, excludedGaps: excludedGaps.length,
    fineSpeechSegments, speechSegments };
}

/**
 * 吞保留词校验（2026-11-01 根因修复：成片丢「白」）：
 * 每个保留词（非 gap、不在 finalSelected）必须被某个 keep 完整覆盖。
 * 页面旧版算法对 edgeOverrides 没有吞词护栏，坏边界会把保留词吞进删除段
 * （实测「白」@112.81 被 [112.712,113.365] 整字吞掉），finalCuts 里看不出来。
 */
function findSwallowedKeptWords(keeps, words, delSet) {
  const bad = [];
  (words || []).forEach((w, i) => {
    if (!w || w.isGap || !(w.end > w.start) || delSet.has(i)) return;
    const ok = keeps.some(k => k.start <= w.start + 0.05 && w.end <= k.end + 0.05);
    if (!ok) bad.push({ idx: i, start: w.start, end: w.end, text: w.word || w.text || '?' });
  });
  return bad;
}

/**
 * 保留字前后余量兜底（2026-11-09）。
 * 页面传来的 finalCuts 只保证「keep 覆盖了字的时间戳」，但 ASR 词时间戳是近似的：
 * 真实声母起音常在时间戳左边，keep 卡在字头就会把「屋」这类短字吃掉
 * （实测成片 31.20~31.42 一片静音，字幕有字、听不到声）。
 * 这里只做「扩」不做「缩」：每个保留字至少要 [start-60ms, end+60ms] 且不短于 120ms
 * 被某个 keep 覆盖，不够就把最近的 keep 拉过去（限幅 0.6s，避免把该剪的停顿拉回来）。
 */
function padKeptWordEdges(keeps, words, delSet) {
  const PAD = 0.06, MINW = 0.12, REACH = 0.6;
  const out = keeps.map(k => ({ start: k.start, end: k.end }));
  let n = 0;
  (words || []).forEach((w, i) => {
    if (!w || w.isGap || !(w.end > w.start) || delSet.has(i)) return;
    // 只保护「短到会被切掉」的字（如「屋」0.08s）。长字本身有足够能量，
    // 每个切点都补 60ms 会把成片整体拉长 7s（实测 2:10.6 → 2:18），节奏就拖了。
    if (w.end - w.start >= 0.18) return;
    const ws = Math.max(0, w.start - PAD);
    const we = Math.max(w.end + PAD, w.start + MINW);
    if (out.some(k => k.start <= ws + 0.005 && k.end >= we - 0.005)) return;
    let best = null, bd = Infinity;
    for (const k of out) {
      const d = k.start > we ? k.start - we : (k.end < ws ? ws - k.end : 0);
      if (d < bd) { bd = d; best = k; }
    }
    if (best && bd <= REACH) {
      best.start = Math.min(best.start, ws);
      best.end = Math.max(best.end, we);
      n++;
    }
  });
  out.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const k of out) {
    const last = merged[merged.length - 1];
    if (last && k.start <= last.end + 0.005) last.end = Math.max(last.end, k.end);
    else merged.push({ start: k.start, end: k.end });
  }
  return { keeps: merged, padded: n };
}

function maxDiff(a, b) {
  if (a.length !== b.length) return Infinity;
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    m = Math.max(m, Math.abs(a[i].start - b[i].start), Math.abs(a[i].end - b[i].end));
  }
  return m;
}

// ── 源视频 ──────────────────────────────────────────────
function resolveVideo(ws, override) {
  if (override) {
    if (!fs.existsSync(override)) fail(`--video 不存在: ${override}`, 2);
    return override;
  }
  const R = path.dirname(ws);                       // <R>/剪口播 → <R>
  const stem = path.basename(R).replace(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}_/, '');
  const dirs = [path.join(R, '素材'), path.join(R, '0_素材'), R];
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    const mp4s = fs.readdirSync(d).filter(f => /\.(mp4|mov|MP4|MOV)$/.test(f));
    if (!mp4s.length) continue;
    const exact = mp4s.find(f => f.replace(/\.[^.]+$/, '') === stem);
    return path.join(d, exact || mp4s[0]);
  }
  return null;
}

// ── 错别字更正 ──────────────────────────────────────────
function mergeCorrections(ws, corrections, dryRun) {
  const entries = Object.entries(corrections || {});
  if (!entries.length) return { changed: 0, file: null, backup: null };
  const p = path.join(ws, '1_转录', 'script_corrections.json');
  const cur = readJSON(p, null) || {};
  const map = Object.assign({}, cur.corrections || {});
  let changed = 0;
  for (const [k, v] of entries) {
    const key = String(k);
    if (map[key] === v) continue;
    map[key] = v;
    changed++;
  }
  if (!changed) return { changed: 0, file: p, backup: null };
  if (dryRun) return { changed, file: p, backup: null, dry: true };
  const backup = backupFile(p);
  cur.corrections = map;
  cur.updatedAt = isoCst();
  writeJSON(p, cur);
  return { changed, file: p, backup };
}

// ── 摘要 ────────────────────────────────────────────────
function buildSummary(ctx) {
  const {
    entry, state, keeps, initial, dur, stats, corr, exp, render, outDir, ws,
  } = ctx;
  const newTotal = keepTotal(keeps);
  // bundle.json 的形态是 {initial:{keeps,...}, ...}，别写成 initial.keeps
  const oldKeeps = initial && initial.initial ? normKeeps(initial.initial.keeps) : null;
  const oldTotal = oldKeeps && oldKeeps.length ? keepTotal(oldKeeps) : null;
  const lines = [];
  lines.push(`# 审核回灌摘要 · ${state.jobId || entry.jobId}`);
  lines.push('');
  lines.push(`- 视频：${entry.videoName || state.videoName || '—'}`);
  lines.push(`- 标题：${(state.title || entry.title || '').trim() || '—'}`);
  lines.push(`- 源时长：${fmt(dur)}（${dur.toFixed(2)}s）`);
  lines.push(`- 成片时长：**${fmt(newTotal)}**（${newTotal.toFixed(2)}s）` +
    (oldTotal != null ? `，AI 初剪 ${fmt(oldTotal)}（${oldTotal.toFixed(2)}s），变化 ${(newTotal - oldTotal >= 0 ? '+' : '')}${(newTotal - oldTotal).toFixed(1)}s` : ''));
  lines.push(`- 保留段：${keeps.length} 段；删掉 ${stats.deleteWords} 个词 / ${stats.runs} 处区间`);
  if (stats.keptGaps) lines.push(`- 保留停顿：${stats.keptGaps} 处（作为 excludedGaps 生效：不内部二次切、吸附不落进去）`);
  if (stats.manualCuts) lines.push(`- 手切静音：${stats.manualCuts} 处`);
  if (stats.edgeOverrides) lines.push(`- 边界微调：${stats.edgeOverrides} 处`);
  lines.push(`- 错别字更正：${corr.changed ? `${corr.changed} 处（已并入 1_转录/script_corrections.json）` : '无'}`);
  lines.push(`- 字幕：${exp.cues} 条，末条止于 ${fmt(exp.lastCueEnd)}`);
  if (exp.textNote) lines.push(`- 字幕文本：${exp.textNote}`);
  lines.push(`- 审核轮次：第 ${state.rev || 0} 次保存${state.completedAt ? '，上次回灌 ' + state.completedAt : ''}`);
  if (render.bgm && render.bgm.id) {
    lines.push(`- 配乐：**${render.bgm.name}**（${render.bgm.id}，${render.bgm.reason === 'page' ? '页面上选的' : '自动随机'}）`);
  }
  if (render.enabled && render.output) {
    lines.push(`- 成片：\`${render.output}\``);
  } else if (render.enabled === false) {
    lines.push('- 渲染：本次跳过（--no-render 或找不到源视频）');
  }
  if (ctx.cardInfo) lines.push(`- 内容卡：${ctx.cardInfo.cardPath}（已追加「审核 · 轮次 ${ctx.cardInfo.round}」）`);
  if (warnings.length) {
    lines.push('');
    lines.push('## 注意');
    warnings.forEach(w => lines.push(`- ${w}`));
  }
  lines.push('');
  lines.push(`_生成于 ${isoCst()} · 工作区 ${ws}_`);
  return lines.join('\n') + '\n';
}

// ── 内容卡回写 ──────────────────────────────────────────
function normTitle(s) {
  return String(s || '').replace(/[\s\-—－·、，,。.！!？?：:；;（）()《》「」【】"'"'']/g, '').toLowerCase();
}

function findContentCard(title) {
  if (!title || !fs.existsSync(CONTENT_CARD_DIR)) return null;
  const files = fs.readdirSync(CONTENT_CARD_DIR).filter(f => f.endsWith('.md'));
  const t = normTitle(title);
  if (!t) return null;
  // 先精确（文件名去前缀后相等），再互相包含
  let best = null;
  for (const f of files) {
    const base = normTitle(f.replace(/\.md$/, '').replace(/^内容卡[｜|_]?/, ''));
    if (!base) continue;
    if (base === t) return path.join(CONTENT_CARD_DIR, f);
    if (!best && (base.includes(t) || t.includes(base))) best = path.join(CONTENT_CARD_DIR, f);
  }
  return best;
}

function writeContentCard(cardPath, ctx, dryRun) {
  const { keeps, dur, stats, corr, render, entry } = ctx;
  const newTotal = keepTotal(keeps);
  let md = fs.readFileSync(cardPath, 'utf8');
  const today = new Date().toISOString().slice(0, 10);

  // 轮次 = 「审核记录」段里已有的「- 第 N 轮」最大值 + 1（没有则从 1 起）
  const recRe = /^##\s*审核记录\s*$/m;
  const sec = recRe.exec(md);
  let maxRound = 0;
  if (sec) {
    const tail = md.slice(sec.index + sec[0].length);
    const stop = /^##\s+\S/m.exec(tail);
    const body = stop ? tail.slice(0, stop.index) : tail;
    (body.match(/- 第\s*(\d+)\s*轮/g) || []).forEach(s => {
      const n = parseInt(/(\d+)/.exec(s)[1], 10);
      if (n > maxRound) maxRound = n;
    });
  }
  const round = maxRound + 1;

  // 1) 「当前进度」行：绝不回退步数（卡已在第 11 步发布包装时，不能被写回「第 9 步」）
  const progRe = /^>\s*当前进度：(.*)$/m;
  const m = progRe.exec(md);
  let progressChanged = false;
  if (m) {
    const raw = m[1].trim();
    const sm = /^第\s*(\d+)\s*步/.exec(raw);
    const step = sm ? parseInt(sm[1], 10) : 0;
    if (step >= 9) {
      // 已到成片及以后：保留原叙述，只追加回灌标记（避免重复追加）
      if (!raw.includes('审核回灌')) {
        md = md.replace(progRe, `> 当前进度：${raw}｜审核回灌 轮次 ${round}（${today}）`);
        progressChanged = true;
      }
    } else {
      const tail = raw.split('｜').slice(1).join('｜').trim();
      md = md.replace(progRe,
        `> 当前进度：第 9 步 成片（审核轮次 ${round}，${today}）` + (tail ? `｜${tail}` : ''));
      progressChanged = true;
    }
  }

  // 2) 追加到已有的「## 审核记录」段（与本仓内容卡既有格式一致）
  let bullet = `- 第 ${round} 轮（手机审核 ${today}）：成片 ${fmt(newTotal)}（源 ${fmt(dur)}，` +
    `删 ${stats.deleteWords} 词 / ${stats.runs} 处` +
    `${corr.changed ? `，改字 ${corr.changed} 处` : ''}）`;
  if (render.output) bullet += `；文件 \`${path.relative(path.dirname(cardPath), render.output)}\``;
  bullet += '。';

  if (sec) {
    const start = sec.index + sec[0].length;
    const tail = md.slice(start);
    const stop = /^##\s+\S/m.exec(tail);
    const end = stop ? start + stop.index : md.length;
    let body = md.slice(start, end).replace(/\s+$/, '');
    if (!body.trim()) body = '\n';
    md = md.slice(0, start) + body + '\n' + bullet + '\n\n' + md.slice(end);
  } else {
    md = md.replace(/\s*$/, '\n') + `\n## 审核记录\n\n${bullet}\n`;
  }

  if (dryRun) return { cardPath, round, dry: true };
  const backup = backupFile(cardPath);
  fs.writeFileSync(cardPath, md, 'utf8');
  return { cardPath, round, backup, progressChanged };
}

// ── 主流程 ──────────────────────────────────────────────
async function main() {
  const o = parseArgs(process.argv.slice(2));
  const entry = pickJob(o);
  const jobId = entry.jobId;

  // 工作区
  let ws = o.ws || entry.localWs || '';
  if (!ws) fail('ledger 没有 localWs，用 --ws 指定 <工作区>/剪口播', 2);
  ws = path.resolve(ws);
  if (!fs.existsSync(path.join(ws, '1_转录', 'subtitles_words.json'))) {
    fail(`工作区不像剪口播工作区（缺 1_转录/subtitles_words.json）：${ws}`, 2);
  }
  log(`🎬 任务 ${jobId}`);
  log(`   工作区 ${ws}`);

  // 幂等闸门（第一道）
  if (entry.status === 'rendered' && !o.force) {
    fail(`这条已经出过片（${entry.renderedAt || '时间未知'}）→ ${entry.outputDir || '?'}\n` +
      '   确需重跑加 --force（会覆盖 4_发布包 同名成片）', 2);
  }
  if (entry.status === 'rendering' && !o.force) {
    fail('这条正在渲染中（ledger=rendering）。若确认是僵尸状态，加 --force', 2);
  }

  // 状态
  const state = await loadState(entry, o);
  state.jobId = state.jobId || jobId;

  // 幂等闸门（第二道）+ 空片拦截
  if (state.complete === true && !o.force) {
    fail('服务器状态标记 complete=true（已回灌过）。确需重跑加 --force', 2);
  }
  if (Array.isArray(state.finalCuts) && state.finalCuts.length === 0) {
    fail('finalCuts 是空数组 = 这条被删空了，拒绝回灌。\n' +
      '   让用户回页面点「恢复 AI 预选」再改，或在群里确认这条要不要留', 2);
  }

  // ── 2026-11-11 分行前置：把审核页定版分行写成字幕导出的断点覆盖文件 ──
  // 用户在审核页看过、甚至手动合并/拆分过的行，出片必须原样执行（所见即所得）。
  // 没带该字段（老页面 / 老审核包）就删掉旧文件，避免上一轮的断点串到这一轮；
  // export_final_subtitles.js 会退回 Agent 语义断句 + 文案标点投影。
  const pageBreaksFile = path.join(ws, '3_审核', '页面断句定版.json');
  const pageLines = (Array.isArray(state.lineBreaks) ? state.lineBreaks : [])
    .filter(Array.isArray)
    .map(r => r.filter(Number.isInteger))
    .filter(r => r.length);
  try {
    if (pageLines.length) {
      writeJSON(pageBreaksFile, {
        jobId: state.jobId || jobId,
        lines: pageLines,
        source: 'review-page',
        writtenAt: isoCst(),
      });
      log(`📐 审核页定版分行 ${pageLines.length} 行 → 出片按此换行（不再重算语义断点）`);
    } else if (fs.existsSync(pageBreaksFile)) {
      fs.rmSync(pageBreaksFile, { force: true });
      log('📐 本轮无页面定版分行（老审核包），出片退回 Agent 语义断句');
    }
  } catch (e) {
    warn(`页面定版分行写入失败（退回语义断句）：${e.message}`);
  }

  // 源视频 / 时长
  const video = resolveVideo(ws, o.video);
  const words = readJSON(path.join(ws, '1_转录', 'subtitles_words.json'), []) || [];
  const dur = durationOf(ws, words);
  log(`   源视频 ${video || '（找不到，渲染会跳过）'}`);
  log(`   源时长 ${fmt(dur)} · 词 ${words.length} 个`);

  // keeps：finalCuts 优先，重算做交叉校验
  let keeps = normKeeps(state.finalCuts);
  let source = 'finalCuts';
  let recomputed = null;
  try {
    recomputed = computeKeepsFromState(state, ws);
  } catch (e) {
    warnings.push(`重算 keeps 失败（不影响使用 finalCuts）：${e.message}`);
  }
  if (!keeps.length) {
    if (!recomputed || !recomputed.keeps.length) fail('状态里没有可用的 finalCuts，重算也失败 → 回灌中止', 2);
    keeps = recomputed.keeps;
    source = 'recompute';
    warn('状态缺 finalCuts，已用 finalSelected/edgeOverrides 重算');
  }

  // 吞词校验（2026-11-01 根因修复：成片丢「白」）：finalCuts 的删除区吞了保留词时，
  // 改用护栏重算的 keeps——保词优先于保页面缓存。护栏在 compute_keeps.js 1.9，
  // 页面部署新版后保存的 finalCuts 不会再吞词，此校验是渲染端最后防线。
  {
    const delSet = new Set((state.finalSelected || []).map(Number));
    const chkWords = (recomputed && recomputed.words && recomputed.words.length) ? recomputed.words : words;
    const swallowed = findSwallowedKeptWords(keeps, chkWords, delSet);
    if (swallowed.length) {
      const list = swallowed.slice(0, 5).map(x => `「${x.text}」@${x.start.toFixed(2)}s`).join('、');
      const recomputedClean = recomputed && recomputed.keeps.length &&
        !findSwallowedKeptWords(recomputed.keeps, chkWords, delSet).length;
      if (recomputedClean) {
        const msg = `finalCuts 吞掉保留词 ${swallowed.length} 个（${list}）——页面旧版无吞词护栏，已改用护栏重算 keeps`;
        warn(msg);
        warnings.push(msg);
        keeps = recomputed.keeps;
        source = 'recompute(吞词救回)';
      } else {
        fail(`finalCuts 吞掉保留词 ${swallowed.length} 个（${list}）且护栏重算仍不干净 → 中止，交 Agent 边界审查`, 2);
      }
    }
  }

  if (source === 'finalCuts' && recomputed && recomputed.keeps.length) {
    const d = maxDiff(keeps, recomputed.keeps);
    if (!Number.isFinite(d)) {
      const msg = `finalCuts ${keeps.length} 段 ≠ 重算 ${recomputed.keeps.length} 段` +
        '（页面与服务端算法可能漂移），已按 finalCuts 执行';
      warn(msg);
      warnings.push(msg);
    } else if (d > XCHECK_TOL) {
      const msg = `finalCuts 与重算结果偏差 ${d.toFixed(2)}s（>${XCHECK_TOL}s）——页面与服务端算法可能漂移，已按 finalCuts 执行`;
      warn(msg);
      warnings.push(msg);
    } else {
      log(`   ✓ 交叉校验通过（偏差 ${d.toFixed(3)}s）`);
    }
  }

  // ── 删除合理性审查（2026-11-01）：成片质量要高于手机端审核，不是照搬 ──
  // 手机端误删兜底（「自己踩」案）：句中断删 + 细图语音无缝跨切点 + 非重说
  // → 自动救回；拿不准的（切点有停顿，可能真重说）落报告交执行 Agent 对话内复核。
  {
    const fss = recomputed && (recomputed.fineSpeechSegments && recomputed.fineSpeechSegments.length)
      ? recomputed.fineSpeechSegments : null;
    if (fss) {
      const audit = require(path.join(SKILL_ROOT, 'pipeline', 'review', 'audit_deletions.js')).run({
        words, deletedSet: new Set((state.finalSelected || []).map(Number)),
        fineSpeechSegments: fss, keeps, duration: dur,
      });
      fs.writeFileSync(path.join(ws, '3_审核', '删除合理性审查.json'),
        JSON.stringify(audit, null, 1));
      if (audit.rescues.length) {
        for (const r of audit.rescues) {
          for (const wi of r.wordIdxs) {
            const k = state.finalSelected.indexOf(wi);
            if (k >= 0) state.finalSelected.splice(k, 1);
          }
          const msg = `删除合理性审查：救回疑似误删「${r.text}」@${r.cut.start.toFixed(2)}s` +
            `（句中断删+语音无缝黏连+非重说）——手机端误选，已在成片剪辑时修正`;
          warn(msg);
          warnings.push(msg);
        }
        recomputed = computeKeepsFromState(state, ws);
        if (recomputed && recomputed.keeps.length) {
          keeps = recomputed.keeps;
          source = 'recompute(误删救回)';
          log(`   ✓ 误删救回后重算：${keeps.length} 段 / ${fmt(keepTotal(keeps))}`);
        }
      }
      if (audit.suspicious.length) {
        const msg = `删除合理性审查：${audit.suspicious.length} 处句中断删存疑（切点有停顿），` +
          '已列入 3_审核/删除合理性审查.json 交 Agent/人工复核';
        warn(msg);
        warnings.push(msg);
      }
    }
  }

  // 2026-11-09：余量兜底试过一版（padKeptWordEdges），实测把 2:10.6 拉到 2:17
  // （127 个字各补 60ms），而「屋」其实没被剪——ASR 时间戳比真实起音早 0.15s，
  // 字幕合并后已经对齐。功能保留但默认不启用，避免悄悄改节奏。
  if (process.env.KOUBO_KEEP_PAD === '1') {
    const delSet2 = new Set((state.finalSelected || []).map(Number));
    const pad = padKeptWordEdges(keeps, words, delSet2);
    if (pad.padded) {
      keeps = pad.keeps;
      log(`   ✓ 保留字余量兜底：${pad.padded} 个字补回前后 60ms（KOUBO_KEEP_PAD=1）`);
    }
  }

  const bad = validateKeeps(keeps, dur);
  if (bad) fail(`keeps 不合法：${bad}`, 2);
  const newTotal = keepTotal(keeps);
  log(`   成片 ${fmt(newTotal)} · 保留 ${keeps.length} 段（来源 ${source}）`);

  // AI 初剪基线（bundle 里）
  // AI 初剪基线：优先本 job 的包；jobId 与包目录不一致时（手动/离线回灌）退回最新的包
  let bundleDir = path.join(ws, '3_审核', 'bundle', jobId);
  if (!fs.existsSync(path.join(bundleDir, 'bundle.json'))) {
    const root = path.join(ws, '3_审核', 'bundle');
    const cands = fs.existsSync(root)
      ? fs.readdirSync(root).map(d => path.join(root, d))
        .filter(d => fs.existsSync(path.join(d, 'bundle.json')))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
      : [];
    if (cands.length) bundleDir = cands[0];
  }
  const initial = readJSON(path.join(bundleDir, 'bundle.json'), null);
  const initialKeeps = initial && initial.initial ? normKeeps(initial.initial.keeps) : null;
  if (initialKeeps && initialKeeps.length) {
    const d = newTotal - keepTotal(initialKeeps);
    log(`   AI 初剪 ${fmt(keepTotal(initialKeeps))} → 现在 ${fmt(newTotal)}（${d >= 0 ? '+' : ''}${d.toFixed(1)}s）`);
  }

  const stats = {
    deleteWords: (state.finalSelected || []).length,
    runs: recomputed ? recomputed.ranges : keeps.length,
    keptGaps: (state.keptGaps || []).length,
    manualCuts: (state.manualCuts || []).length,
    edgeOverrides: (state.edgeOverrides || []).length,
  };
  // keptGaps 从 v1.7 起真正生效：computeKeepsFromState 把它作为 excludedGaps 传给算法。
  // 但它在两处仍会被删除段压过去，这里只能提示、不能在数字上假装：
  //   ① 该静音段落在被删的词里 → 整段跟着删，留不住；
  //   ② 页面算出的 finalCuts 与重算有偏差时，已 finalCuts 为准（交叉校验已单独告警）。
  if (stats.keptGaps && !recomputed) {
    const msg = `state.keptGaps 有 ${stats.keptGaps} 条，但本次直接用页面给的 finalCuts（未重算），excludedGaps 只在重算路径生效`;
    warn(msg);
    warnings.push(msg);
  }

  if (o.dryRun) {
    log('');
    log('🧪 dry-run：不做任何写入。将执行：');
    const steps = [];
    steps.push(`备份并写入 3_审核/subtitles_final.json 的 keeps（${keeps.length} 段 / ${newTotal.toFixed(2)}s）`);
    steps.push(`合并 corrections（${Object.keys(state.corrections || {}).length} 条）→ 1_转录/script_corrections.json`);
    steps.push('node export_final_subtitles.js <ws> --keeps-override');
    if (o.render && video) {
      steps.push(`KEEPS_OVERRIDE=1 WORKSPACE_OVERRIDE=${path.dirname(ws)} RUN_STAGE=final bash run_cut.sh ${video}`);
      steps.push('finalize_concat.py → 4_发布包（4K + 封面）');
    } else if (o.render && !video) {
      steps.push('（无源视频，渲染会跳过；--video 可指定）');
    }
    steps.push('归档 review_state.json / review_summary.md、ledger、服务器 complete');
    steps.forEach((t, i) => log(`   ${i + 1}) ${t}`));
    return;
  }

  // ── ① 写回 keeps ──
  const sfPath = path.join(ws, '3_审核', 'subtitles_final.json');
  const sfPrev = readJSON(sfPath, null);
  if (!sfPrev) fail(`缺 3_审核/subtitles_final.json（先跑 export_final_subtitles.js 生成基线）：${sfPath}`, 2);
  const sfBackup = backupFile(sfPath);
  const sfNext = Object.assign({}, sfPrev, {
    keeps,
    keepsSource: 'review',
    reviewedAt: isoCst(),
  });
  writeJSON(sfPath, sfNext);
  log(`💾 keeps 已写回 ${path.basename(sfPath)}（备份 ${sfBackup ? path.basename(sfBackup) : '无'}）`);

  // ── ② 错别字更正 ──
  const corr = mergeCorrections(ws, state.corrections, false);
  if (corr.changed) log(`✎ 错别字更正 ${corr.changed} 处 → ${path.basename(corr.file)}`);

  // ── ③ 重排字幕时间轴（先验，再渲染）──
  const expRun = run(NODE_BIN, [EXPORT_JS, ws, '--keeps-override',
    ...(video ? ['--video', video] : [])]);
  if (!expRun.ok) {
    restore(sfPath, sfBackup);
    fail('export_final_subtitles.js --keeps-override 失败（已回退 keeps 文件）', 3);
  }

  // 校验产物
  const sfAfter = readJSON(sfPath, null);
  const exp = { cues: 0, lastCueEnd: 0 };
  if (!sfAfter || !Array.isArray(sfAfter.cues) || !sfAfter.cues.length) {
    restore(sfPath, sfBackup);
    fail('重排后 subtitles_final.json 没有 cues（已回退 keeps 文件）', 3);
  }
  exp.cues = sfAfter.cues.length;
  exp.lastCueEnd = Math.max(...sfAfter.cues.map(c => Number(c.end) || 0));
  const keepsDrift = maxDiff(normKeeps(sfAfter.keeps), keeps);
  if (keepsDrift > 0.0005) {
    const msg = `写入的 keeps 与重排后文件不一致（偏差 ${keepsDrift.toFixed(3)}s）`;
    warn(msg);
    warnings.push(msg);
  }
  if (exp.lastCueEnd > newTotal + 1.0) {
    const msg = `末条字幕止于 ${fmt(exp.lastCueEnd)}，超出成片 ${fmt(newTotal)} ${(exp.lastCueEnd - newTotal).toFixed(1)}s——字幕可能被截断`;
    warn(msg);
    warnings.push(msg);
  }
  log(`🔤 字幕重排完成：${exp.cues} 条，末条止于 ${fmt(exp.lastCueEnd)}`);

  // ── ③b 成片字幕 vs 审核页文本：整体一致性审查（2026-11-10 重写，2026-11-11 补分行核验）──
  // 整体文本：把成片每条字幕首尾相连，跟「审核页上保留的文本」首尾相连，比字符级差异。
  // 2026-11-11 起分行不再允许自由重排（用户已在审核页逐行审过），下方另做逐行 wordIdxs 比对。
  // 判据分两级：
  //   · 字符级差异（的/地、呐/啊、文案对齐带来的单字增删）→ 放行，逐条记日志；
  //   · 整块增删改写（丢一句 / 多一句 / 成句被替换）→ 告警 + 落盘报告，交复检页与人工。
  // 红线只有一条：不许「成片比审核页少了整句」，也不许「成片冒出审核页没有的整句」。
  {
    const PUNCT_ALL = /[\s，。、！？；：,.!?;:…—·“”‘’"'（）()《》〈〉【】\[\]～~]/g;
    const normText = (s) => String(s || '').replace(PUNCT_ALL, '');
    const BLOCK_MAX = 8;    // 单块最多允许 8 个字的差异，超过就当整块改写/丢句
    const RATIO_MAX = 0.06; // 总差异率上限（增删两侧合计 / 页面字数）

    // 页面文本 = 审核页上「保留下来的那些词」，应用她的错别字修正后首尾相连。
    // 审核页加载的是 words.json（不是字幕 cues），所以必须用 words 才能还原她看到的字。
    // 页面上显示的是「已按文案校正过」的词表（build_review_bundle 写的 words.json），
    // 所以比对基准也要叠加 script_corrections，否则会把脚本级校正当成违规改动。
    const fileCorr = (readJSON(path.join(ws, '1_转录', 'script_corrections.json'), {}) || {}).corrections || {};
    const corrMap = Object.assign({}, fileCorr, (state && state.corrections) || {});
    const keptRanges = keeps.map(k => (k.start !== undefined
      ? [Number(k.start), Number(k.end)] : [Number(k[0]), Number(k[1])]));
    const inKept = (t) => keptRanges.length === 0
      || keptRanges.some(([a, b]) => t >= a && t <= b);
    const pageChars = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (!w || w.isGap) continue;
      const mid = (Number(w.start) + Number(w.end)) / 2;
      if (!inKept(mid)) continue;
      const fix = corrMap[String(i)];
      pageChars.push(fix != null ? String(fix) : String(w.text || ''));
    }
    const pageText = normText(pageChars.join(''));
    const finalText = normText(sfAfter.cues.map(c => String(c.text || '')).join(''));
    const bundleCues = (initial && initial.initial && Array.isArray(initial.initial.subtitleCues))
      ? initial.initial.subtitleCues.length : null;

    // 字符级 LCS 求差异块（600~800 字是毫秒级；超长片降级只看字数）
    const diffBlocks = (a, b) => {
      const n = a.length, m = b.length;
      if (n * m > 2.4e6) return null;
      const W = m + 1;
      const dp = new Uint16Array((n + 1) * W);
      for (let i = n - 1; i >= 0; i--) {
        for (let jj = m - 1; jj >= 0; jj--) {
          dp[i * W + jj] = a[i] === b[jj]
            ? dp[(i + 1) * W + jj + 1] + 1
            : Math.max(dp[(i + 1) * W + jj], dp[i * W + jj + 1]);
        }
      }
      const out = [];
      let i = 0, jj = 0, cur = null;
      while (i < n && jj < m) {
        if (a[i] === b[jj]) {
          if (cur) { out.push(cur); cur = null; }
          i++; jj++;
        } else if (dp[(i + 1) * W + jj] >= dp[i * W + jj + 1]) {
          cur = cur || { page: '', final: '', at: i };
          cur.page += a[i]; i++;
        } else {
          cur = cur || { page: '', final: '', at: i };
          cur.final += b[jj]; jj++;
        }
      }
      while (i < n) { cur = cur || { page: '', final: '', at: i }; cur.page += a[i]; i++; }
      while (jj < m) { cur = cur || { page: '', final: '', at: jj }; cur.final += b[jj]; jj++; }
      if (cur) out.push(cur);
      return out;
    };

    const report = {
      checkedAt: isoCst(),
      jobId,
      pageChars: pageText.length,
      finalChars: finalText.length,
      bundleCues,
      finalCues: sfAfter.cues.length,
      blocks: [],
      ok: true,
      note: '审核页文本取自 words.json（页面显示的就是它）+ 错别字修正 + 当前保留段；'
        + '成片文本取 subtitles_final.json 的 cues，整体比字符级差异；'
        + '2026-11-11 起分行另行逐行核验（审核页审过的换行必须等于成片换行）。',
    };

    // ── 2026-11-11 分行前置：页面定版断点 vs 成片实际分行 ──
    // 以前只比「整体文本」，断句条数允许不同；现在用户审过分行，就不能再偷偷重排。
    // ⚠️ 页面行里可能还挂着「她已经删掉」的词：删词不会回头重算 lineBreaks 的行数组，
    //    旧下标就留在行里。成片 cue 只含保留词，直接比会假报警（2026-11-11 实测
    //    2 行差异全是这种情况：页面行含 285-287「好日子」重复、504「要」，成片已删）。
    //    所以先按删除集过滤，再比「哪些保留词落在哪一行」——这才是真正的断点。
    const delIdx = new Set((state.finalSelected || []).map(Number));
    const normRow = (a) => (Array.isArray(a)
      ? a.filter(x => !delIdx.has(Number(x))).sort((x, y) => x - y).join(',') : '');
    const pageRows = pageLines.map(normRow).filter(Boolean);
    const finalRows = (sfAfter.cues || []).map(c => normRow(c.wordIdxs)).filter(Boolean);
    report.lineBreakSource = sfAfter.lineBreakSource || 'unknown';
    report.pageLines = pageRows.length;
    report.finalLines = finalRows.length;
    if (pageRows.length && finalRows.length) {
      const same = pageRows.length === finalRows.length
        && pageRows.every((r, i) => r === finalRows[i]);
      report.lineBreaksMatch = same;
      if (!same) {
        const msg = `成片字幕分行与审核页定版不一致（页面 ${pageRows.length} 行 / 成片 ${finalRows.length} 行）`
          + '——核对 3_审核/页面断句定版.json 与 subtitles_final.json 的 wordIdxs';
        warn(msg);
        warnings.push(msg);
        report.note += ' 【分行核验】未通过：' + msg;
      } else {
        log(`📐 分行一致性：${pageRows.length} 行与审核页定版逐行一致（断点源 ${report.lineBreakSource}）`);
      }
    } else {
      report.lineBreaksMatch = null;
      report.note += pageRows.length
        ? ' 【分行核验】成片 cues 缺 wordIdxs（旧版导出），无法逐行比对。'
        : ' 【分行核验】本轮无页面定版断点（老审核包），沿用 Agent 语义断句。';
    }

    const blocks = diffBlocks(pageText, finalText);
    if (!blocks) {
      report.note += ' 文案超长，跳过逐字比对。';
      log(`🧷 字幕文本一致性：文案超长，跳过逐字比对（页面 ${pageText.length} 字 / 成片 ${finalText.length} 字）`);
    } else if (!pageText.length) {
      report.note += ' 读不到页面文本，跳过。';
      warn('读不到审核页文本（words / 保留段异常），跳过字幕一致性审查');
      warnings.push('字幕一致性审查跳过：读不到审核页文本');
    } else {
      let delC = 0, insC = 0, maxBlock = 0;
      const severe = [];
      for (const b of blocks) {
        const pl = [...b.page].length, fl = [...b.final].length;
        const bl = Math.max(pl, fl);
        delC += pl; insC += fl;
        maxBlock = Math.max(maxBlock, bl);
        const tail = pageText.slice(b.at + pl, b.at + pl + 8);
        const ctx = pageText.slice(Math.max(0, b.at - 8), b.at) + '｜'
          + (b.page || '∅') + '→' + (b.final || '∅') + '｜' + tail;
        report.blocks.push({ page: b.page, final: b.final, len: bl, context: ctx });
        if (bl > BLOCK_MAX) severe.push({ ctx, bl });
      }
      const ratio = (delC + insC) / Math.max(1, pageText.length);
      report.delChars = delC;
      report.insChars = insC;
      report.maxBlock = maxBlock;
      report.ratio = Number(ratio.toFixed(4));
      report.ok = severe.length === 0 && ratio <= RATIO_MAX;

      exp.textNote = report.ok
        ? `与审核页整体一致（页面 ${pageText.length} 字 / 成片 ${finalText.length} 字，`
          + `差异 ${blocks.length} 处共 ${delC + insC} 字，最大块 ${maxBlock} 字；断句 ${sfAfter.cues.length} 条）`
        : `与审核页有明显出入（最大整块 ${maxBlock} 字，差异率 ${(ratio * 100).toFixed(1)}%），见 3_审核/字幕文本一致性.json`;
      if (report.ok) {
        log(`🧷 字幕文本一致性：整体一致（页面 ${pageText.length} 字 / 成片 ${finalText.length} 字，`
          + `差异 ${blocks.length} 处共 ${delC + insC} 字，最大块 ${maxBlock} 字；断句 ${sfAfter.cues.length} 条，分行核验见下）`);
        for (const b of blocks.slice(0, 8)) {
          log(`   · 「${b.page || '∅'}」→「${b.final || '∅'}」（字符级，放行）`);
        }
      } else {
        const msg = `字幕文本与审核页有明显出入：${severe.length} 处整块差异（最大 ${maxBlock} 字），`
          + `总差异率 ${(ratio * 100).toFixed(1)}% —— 已写 3_审核/字幕文本一致性.json，请复核`;
        warn(msg);
        warnings.push(msg);
        for (const s of severe.slice(0, 8)) log(`   ✗ ${s.ctx}（${s.bl} 字）`);
      }
    }

    // ── 2026-11-12：字幕 vs 飞书逐字稿（补上「两边一起错也算一致」的盲区）──
    // 以前只比「审核页文本 vs 成片文本」，两者同源：词表带错字时两边都错，
    // blocks=[] / ok=true 一路绿灯（11-12「闭死 vs 闭实」实测）。
    // 这里另比文案，把差异分成三类：一对一单字替换＝疑似 ASR 识别错误（要修，不是用户写错）、
    // 成片多字＝她现场多说（音频里有，可保留或删，由人定）、成片少字＝少说（不硬补）。
    {
      const fei = readJSON(path.join(ws, '1_转录', 'feishu_script.json'), {}) || {};
      const scriptPure = normText(String(fei.script || ''));
      if (scriptPure) {
        const A = [...scriptPure], B = [...finalText];
        const n = A.length, m = B.length, W = m + 1;
        const dp = new Uint16Array((n + 1) * W);
        for (let i = n - 1; i >= 0; i--) {
          for (let j = m - 1; j >= 0; j--) {
            dp[i * W + j] = A[i] === B[j]
              ? dp[(i + 1) * W + j + 1] + 1
              : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
          }
        }
        const ops = [];
        let i = 0, j = 0;
        while (i < n && j < m) {
          if (A[i] === B[j]) { ops.push(['=', A[i], B[j]]); i++; j++; }
          else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) { ops.push(['-', A[i], '']); i++; }
          else { ops.push(['+', '', B[j]]); j++; }
        }
        while (i < n) { ops.push(['-', A[i], '']); i++; }
        while (j < m) { ops.push(['+', '', B[j]]); j++; }
        const cjk = ch => /[\u4e00-\u9fa5]/.test(ch || '');
        const suspects = [], extra = [], missing = [];
        let k = 0;
        while (k < ops.length) {
          if (ops[k][0] === '=') { k++; continue; }
          const g = [];
          while (k < ops.length && ops[k][0] !== '=') { g.push(ops[k]); k++; }
          const dels = g.filter(o => o[0] === '-'), ins = g.filter(o => o[0] === '+');
          if (dels.length === 1 && ins.length === 1 && cjk(dels[0][1]) && cjk(ins[0][2])) {
            suspects.push({ subtitle: ins[0][2], script: dels[0][1] });
          } else {
            for (const o of ins) extra.push(o[2]);
            for (const o of dels) missing.push(o[1]);
          }
        }
        report.vsScript = {
          source: fei.source === 'local' ? ('local:' + (fei.local_path || '')) : (fei.record_id || 'feishu'),
          scriptChars: scriptPure.length,
          finalChars: finalText.length,
          suspectAsrErrors: suspects,
          extraChars: extra.join(''),
          missingChars: missing.join(''),
          ok: suspects.length === 0,
          note: '文案逐字稿是正字来源：一对一单字差异＝ASR 识别错误（须按文案纠正）；识别稿多字＝用户多说（音频里有，不影响原意时字幕酌情保留、保音画同步）；少字＝用户少说/ASR 漏识别（不硬补，字幕跟实际语音）',
        };
        if (suspects.length) {
          const msg = `字幕与飞书逐字稿有 ${suspects.length} 处疑似 ASR 识别错误：`
            + suspects.slice(0, 8).map(x => `${x.subtitle}→${x.script}`).join('、')
            + '（页面与成片同源，旧的一致性比对查不出来）→ 见 3_审核/字幕文本一致性.json 的 vsScript';
          warn(msg);
          warnings.push(msg);
          report.note += ' 【文案比对】' + msg;
        } else {
          log(`🧷 字幕 vs 飞书文案：无一对一单字差异（多说 ${extra.length} 字 / 少说 ${missing.length} 字）`);
        }
      } else {
        report.vsScript = { skipped: true, reason: '没有飞书逐字稿（ASR-only）' };
      }
    }

    try {
      fs.writeFileSync(path.join(ws, '3_审核', '字幕文本一致性.json'),
        JSON.stringify(report, null, 1));
    } catch (e) {
      warn(`写字幕文本一致性报告失败：${e.message}`);
    }
  }

  // ── ④ 渲染 ──
  const render = { enabled: false, project: null, output: null, outDir: null };
  // 审查用 python（.venv 优先）；--reuse-render 分支也要用，提到分支外面
  const py = fs.existsSync(path.join(SKILL_ROOT, '.venv/bin/python'))
    ? path.join(SKILL_ROOT, '.venv/bin/python') : 'python3';
  if (o.reuseRender) {
    // 2026-11-11：复用已有 4K 成片，只重跑「时长核对 + 一致性审查 + 归档」。
    // 场景：渲染本身成功、但审查规则误判（如末段包络被成片音频末尾截断判成错位）——
    // 重渲几分钟毫无意义，成片一个字节都不会变。注意审查仍然真跑，不是跳过。
    const reuseDir = path.join(ws, '4_发布包');
    const reuseMp4 = fs.existsSync(reuseDir)
      ? fs.readdirSync(reuseDir).filter(f => f.endsWith('.mp4'))
        .map(f => ({ f, t: fs.statSync(path.join(reuseDir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t) : [];
    if (!reuseMp4.length) fail('--reuse-render 但 4_发布包 里没有 mp4：先正常渲染一次再用它', 2);
    render.enabled = true;
    render.reused = true;
    render.outDir = reuseDir;
    render.output = path.join(reuseDir, reuseMp4[0].f);
    patchLedger(jobId, { status: 'rendering', renderingAt: isoCst() });
    log(`♻️ 复用已有成片：${reuseMp4[0].f}（跳过重渲，仍跑时长核对 + 一致性审查）`);
  } else if (!o.render) {
    log('⏭️ --no-render：跳过渲染');
  } else if (!video) {
    const msg = '找不到源视频（<工作区>/素材/*.mp4），跳过渲染；可用 --video 指定';
    warn(msg);
    warnings.push(msg);
  } else {
    patchLedger(jobId, { status: 'rendering', renderingAt: isoCst() });
    const R = path.dirname(ws);
    const outputRoot = path.dirname(R);
    // Concat 源码位置：两处子脚本的默认值都看 CONCAT_SRC（run_cut.sh 用 $HOME/project/Concat）。
    // 显式透传，避免 HOME 被改（sudo / 测试 / launchd）时指向一个不存在的目录。
    const concatSrc = process.env.CONCAT_SRC || path.join(os.homedir(), 'project', 'Concat');
    if (!fs.existsSync(path.join(concatSrc, 'src/target/release/concat-cli'))) {
      const msg = `找不到 concat-cli（${concatSrc}/src/target/release/concat-cli），渲染会失败；` +
        '用 CONCAT_SRC 环境变量指向 Concat 源码目录';
      warn(msg);
      warnings.push(msg);
    }
    const renderLog = path.join(ws, '3_审核', 'review_render.log');
    // 2026-11-09：页面「封面文案」优先。用户在审核页改过字，出片就必须按她改的做封面
    //（build_cover_project 读 2_分析/封面.json 的 title）。只改 title，保住 time/note。
    const covTitle = String(state.coverTitle || '').replace(/\s+/g, ' ').trim();
    if (covTitle) {
      const covPath = path.join(ws, '2_分析', '封面.json');
      let cov = {};
      try { cov = JSON.parse(fs.readFileSync(covPath, 'utf8')) || {}; } catch (e) { cov = {}; }
      if (cov.title !== covTitle) {
        if (cov.title) cov._agentTitle = cov.title;   // 留痕：Agent 原来写的什么
        cov.title = covTitle;
        cov.editedBy = 'page';
        fs.mkdirSync(path.dirname(covPath), { recursive: true });
        fs.writeFileSync(covPath, JSON.stringify(cov, null, 1), 'utf8');
        log(`🖼️  封面文案采用页面修改版：${covTitle}`);
      }
    }
    log('');
    log('🎬 渲染中（美颜 → Concat 时间线 → 封面项目），这一步最慢…');
    log(`   实时日志：tail -f "${renderLog}"`);
    // BGM（2026-11-09）：页面选的曲子优先（review_state.bgm），空 / random / 已下架 → 随机挑一条。
    // 曲库缺失时退回老的单曲，保证 BGM 这一环永远不会让整条片渲染失败。
    const bgmChoice = BGM.resolveChoice(String(state.bgm || '').trim());
    if (bgmChoice.file) {
      log(`🎵 BGM：${bgmChoice.track.name}（${bgmChoice.id}，` +
        `${bgmChoice.reason === 'page' ? '页面选的' : '随机配的'}，音量 ${bgmChoice.volume}）`);
      render.bgm = {
        id: bgmChoice.id,
        name: bgmChoice.track ? bgmChoice.track.name : null,
        reason: bgmChoice.reason,
        volume: bgmChoice.volume,
      };
    } else {
      warn('BGM 曲库不可用，改用 skill 内置单曲兜底');
    }
    // 音量不传：build_concat_timeline 自动按 BGM 实测响度反推（人声目标 -16 LUFS 下 14dB），
    // 比固定系数稳——曲库里每首曲子入库时归一过 -18 LUFS，但兜底/外部文件没这个保证。
    const bgmEnv = bgmChoice.file ? { BGM_FILE: bgmChoice.file } : {};
    const t0 = Date.now();
    const rc = runTee(BASH_BIN, [RUN_CUT, video, outputRoot], renderLog, {
      env: Object.assign({}, SUB_ENV, {
        RUN_STAGE: 'final',
        KEEPS_OVERRIDE: '1',
        WORKSPACE_OVERRIDE: R,
        RENDER: 'concat',
        CONCAT_SRC: concatSrc,
      }, bgmEnv),
    });
    if (!rc.ok) {
      console.error(tailLines(rc.out, 40));
      patchLedger(jobId, { status: 'failed', failedAt: isoCst(), error: 'run_cut 失败' });
      fail('run_cut.sh 渲染失败（keeps/cues 已保留，修好后可加 --force 重跑；' +
        `完整日志 ${renderLog}）`, 3);
    }
    const mProj = /成片项目:\s*(.+)$/m.exec(rc.out);
    render.project = mProj ? mProj[1].trim() : null;
    if (!render.project) {
      console.error(tailLines(rc.out, 40));
      patchLedger(jobId, { status: 'failed', failedAt: isoCst(), error: '未解析到成片项目' });
      fail('未能从 run_cut.sh 输出解析出「成片项目」路径（RENDER 可能不是 concat）', 3);
    }
    log(`   成片项目 ${render.project}（${((Date.now() - t0) / 1000).toFixed(0)}s）`);
    render.log = renderLog;

    // 4K 导出（finalize 的 DEFAULT_CLI 也看 CONCAT_SRC）
    const outDir = path.join(ws, '4_发布包');
    log('🎞️ 4K 导出…');
    const t1 = Date.now();
    const fin = runTee(py, [FINALIZE, '--project', render.project, '--out', outDir], renderLog, {
      append: true,
      env: Object.assign({}, SUB_ENV, { CONCAT_SRC: concatSrc }),
    });
    if (!fin.ok) {
      patchLedger(jobId, { status: 'failed', failedAt: isoCst(), error: 'finalize 失败' });
      fail('finalize_concat.py 导出失败（成片项目已建好，可手动重跑 finalize）', 3);
    }
    const mp4s = fs.existsSync(outDir)
      ? fs.readdirSync(outDir).filter(f => f.endsWith('.mp4')) : [];
    const newest = mp4s
      .map(f => ({ f, t: fs.statSync(path.join(outDir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)[0];
    render.enabled = true;
    render.outDir = outDir;
    render.output = newest ? path.join(outDir, newest.f) : null;
    log(`   ✅ ${render.output || outDir}（${((Date.now() - t1) / 1000).toFixed(0)}s）`);

  }

  // ── ④b 成片时长核对 + 一致性审查（正常渲染与 --reuse-render 都跑）──
  // 成片时长核对：成片时长 = 各轨最大终点，任何一轨（尤其 BGM）落错位置都会让
  // 导出比时间线长（实测 BGM 落在播放头 20.166s → 140.3s 的片导出成 160.47s，
  // 尾部 20s 黑场）。无人值守时没人翻看，所以必须在这里量一次。
  if (render.output) {
    const probe = runCapture(FFPROBE_BIN, ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=nw=1:nk=1', render.output]);
    const gotDur = parseFloat(String(probe.stdout || '').trim());
    if (Number.isFinite(gotDur) && gotDur > 0) {
      render.duration = round3(gotDur);
      const drift = gotDur - newTotal;
      if (Math.abs(drift) > 1.0) {
        const msg = `成片时长 ${gotDur.toFixed(2)}s 与定稿 keeps ${newTotal.toFixed(2)}s 差 ` +
          `${drift >= 0 ? '+' : ''}${drift.toFixed(1)}s${drift > 0 ? '（尾部可能是黑场）' : ''}` +
          '——先去 Concat GUI 看「成片_*」项目的时间线各轨末端是否对齐';
        warn(msg);
        warnings.push(msg);
      } else {
        log(`   ✓ 成片时长 ${gotDur.toFixed(2)}s（定稿 ${newTotal.toFixed(2)}s，差 ${drift.toFixed(2)}s）`);
      }
    }
  }

  // ── 成片一致性审查（2026-11-01）：手机端审核定稿 ↔ 最终成片 必须一致 ──
  // 手机审核的价值 = 「听到的就是成片」。机器听审兜底脚本算法覆盖不到的环节：
  // 逐 keep 包络相关（对 denoise/enhance/loudness 滤镜鲁棒）+ 全片人声扫描，
  // 不一致 → 不进发布包、服务器不置 complete；报告落盘 3_审核/成片一致性审查.json，
  // 交执行 Agent 检查修复（吞词/错段/工程复用污染）后 --force 重跑。
  if (render.output) {
    const repPath = path.join(ws, '3_审核', '成片一致性审查.json');
    const chk = runCapture(py, [VERIFY_OUTPUT, '--ws', ws, '--video', render.output, '--report', repPath]);
    if (chk.stdout) chk.stdout.trim().split('\n').forEach((l) => log('   ' + l));
    if (chk.status !== 0) {
      patchLedger(jobId, { status: 'failed', failedAt: isoCst(), error: '成片一致性审查未通过' });
      fail('成片与手机端审核定稿不一致（审查报告：3_审核/成片一致性审查.json）——禁止交付，修复后 --force 重跑', 3);
    }
    try {
      const rep = JSON.parse(fs.readFileSync(repPath, 'utf8'));
      if (Array.isArray(rep.warns) && rep.warns.length) {
        const msg = `一致性审查 ${rep.warns.length} 段包络相关偏低（最低 ${rep.minCorr}），Agent 留意核对`;
        warn(msg);
        warnings.push(msg);
      }
    } catch (e) { /* 报告读不到不阻断（审查本身已通过） */ }
  }

  // ── ⑤ 归档 ──
  const archiveState = path.join(ws, '3_审核', 'review_state.json');
  writeJSON(archiveState, Object.assign({}, state, {
    jobId, archivedAt: isoCst(), localWs: ws,
    // 记下这一版实际用的 BGM，下一轮复检时页面/Agent 都能对上「上一版配的哪首」
    bgmUsed: (render.bgm && render.bgm.id) || state.bgm || '',
  }));

  const ctx = { entry, state, keeps, initial, dur, stats, corr, exp, render, ws };
  const summaryPath = path.join(ws, '3_审核', 'review_summary.md');
  fs.writeFileSync(summaryPath, buildSummary(ctx), 'utf8');
  log(`🗂️ 归档 ${path.basename(archiveState)} · ${path.basename(summaryPath)}`);

  // ── ⑥ 内容卡 ──
  let cardInfo = null;
  const title = (state.title || entry.title || '').trim();
  const cardPath = o.contentCard || findContentCard(title);
  if (cardPath && fs.existsSync(cardPath)) {
    try {
      cardInfo = writeContentCard(cardPath, ctx, false);
      log(`📇 内容卡已回写：${path.basename(cardPath)}（轮次 ${cardInfo.round}）`);
    } catch (e) {
      const msg = `内容卡回写失败（不阻塞）：${e.message}`;
      warn(msg); warnings.push(msg);
    }
  } else {
    log('📇 没匹配到内容卡（用 --content-card 指定路径），跳过回写');
  }

  // 摘要里补内容卡信息（重写一次，保持单一来源）
  ctx.cardInfo = cardInfo;
  fs.writeFileSync(summaryPath, buildSummary(ctx), 'utf8');

  // ── ⑦ ledger ──
  patchLedger(jobId, {
    status: 'rendered',
    renderedAt: isoCst(),
    outputDir: render.outDir || null,
    outputFile: render.output || null,
    summaryPath,
    keepsTotal: round3(newTotal),
    keepsSegments: keeps.length,
    // 重试成功要把上一次的失败痕迹清掉：patchLedger 是合并写，不清就永远留着
    // 旧 failedAt/error（2026-11-11 实测：修好重跑成功后，ledger 里仍写着
    // 「成片一致性审查未通过」，事后查记录会误判这条没出片）。
    failedAt: null,
    error: null,
  });

  // ── ⑧ 服务器 complete ──
  let completeResp = null;
  let adminToken = o.adminToken;
  if (!adminToken && fs.existsSync(ADMIN_TOKEN_FILE)) {
    adminToken = fs.readFileSync(ADMIN_TOKEN_FILE, 'utf8').trim();
  }
  if (!adminToken) {
    const msg = `没拿到 admin_token（${ADMIN_TOKEN_FILE} 不存在），服务器 complete 未置位；` +
      '纯本地回灌不影响出片，但页面不会显示「已回灌」';
    warn(msg); warnings.push(msg);
  } else if (entry.url) {
    const u = new URL(entry.url);
    const base = (o.server || `${u.protocol}//${u.host}`).replace(/\/+$/, '');
    try {
      const r = await httpJSON(`${base}/api/complete?k=${encodeURIComponent(adminToken)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId }),
      });
      if (r.status === 200) { completeResp = r.json; log('☑️ 服务器已标记 complete'); }
      else { const msg = `服务器 complete 置位失败：HTTP ${r.status}`; warn(msg); warnings.push(msg); }
    } catch (e) {
      const msg = `服务器 complete 置位失败（网络）：${e.message}`;
      warn(msg); warnings.push(msg);
    }
  }

  // ── 结果 ──
  const result = {
    ok: true,
    jobId,
    ws,
    keeps: { segments: keeps.length, total: round3(newTotal), source },
    initialTotal: initialKeeps ? round3(keepTotal(initialKeeps)) : null,
    stats,
    corrections: corr.changed,
    cues: exp.cues,
    render: { enabled: render.enabled, project: render.project, output: render.output },
    summaryPath,
    statePath: archiveState,
    contentCard: cardInfo ? cardInfo.cardPath : null,
    complete: completeResp ? completeResp.complete : null,
    warnings,
  };
  if (o.json) {
    console.log('\n---RESULT---');
    console.log(JSON.stringify(result, null, 2));
  } else {
    log('');
    log(`✅ 回灌完成：${fmt(newTotal)} 成片${render.output ? ' → ' + render.output : '（未渲染）'}`);
    if (warnings.length) log(`⚠️ 有 ${warnings.length} 条注意项，见 ${summaryPath}`);
  }
}

function restore(file, backup) {
  if (!backup || !fs.existsSync(backup)) return;
  try { fs.copyFileSync(backup, file); console.error(`↩️ 已回退 ${path.basename(file)}`); }
  catch (e) { console.error(`↩️ 回退失败: ${e.message}`); }
}

main().catch(e => {
  console.error('❌ 未捕获异常:', e && e.stack ? e.stack : e);
  process.exit(3);
});
