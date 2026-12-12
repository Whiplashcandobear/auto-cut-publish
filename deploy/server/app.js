#!/usr/bin/env node
/**
 * Mom-IP 移动端审核服务（M3）
 *
 * 零第三方依赖，原生 http，只监听 127.0.0.1，对外统一由 nginx 反代 127.0.0.1:8793。
 *
 * 接口（全部要求 ?k=<job_token>，不匹配一律 404，不暴露「存在但无权」）：
 *   GET  /healthz                      探活，返回 ok（不需要 token）
 *   GET  /r/:jobId/                    审核页（public/index.html）
 *   GET  /r/:jobId/api/bundle          审核包元信息（bundle.json，去掉 jobToken）
 *   GET  /r/:jobId/api/state           当前审核状态（review_state.json）
 *   POST /r/:jobId/api/state           保存状态（body 带 rev，不匹配返回 409 + 最新状态）
 *   POST /r/:jobId/api/beacon          sendBeacon 兜底保存（同 state，但不回包体）
 *   GET  /r/:jobId/audio.mp3           音频（支持 Range，iOS Safari 拖动进度必需）
 *   GET  /r/:jobId/words.json          逐字稿
 *   GET  /r/:jobId/silence_periods.json
 *   GET  /r/:jobId/peaks.json
 *   GET  /r/:jobId/compute_keeps.js    切割算法（前后端单一来源，供页面本地预览）
 *   GET  /r/:jobId/frames/:name        缩略图（M6，白名单文件名）
 *   GET  /r/:jobId/bgm/index.json      BGM 曲库清单（bgm/library.json，2026-11-09）
 *   GET  /r/:jobId/bgm/:id.mp3         BGM 试听片段（45s，支持 Range，2026-11-09）
 *   GET  /r/:jobId/api/render          渲染进度（页面轮询）
 *   POST /r/:jobId/api/render          页面「改好了，出片」→ 写 render_request.json
 *
 * 管理接口（要求 ?k=<admin_token>，token 文件不存在则整组关闭）：
 *   GET  /api/jobs                     任务索引（index.json）
 *   POST /api/jobs                     登记新任务（body: {jobId}）
 *   POST /api/complete                 置「已回灌」（body: {jobId, complete?}；页面无权置位）
 *   GET  /api/pending                  待出片队列（本机 watcher 轮询）
 *   POST /api/render-state             watcher 回报 接手/完成/失败
 *
 * 环境变量（/opt/koubo-review/.env）：
 *   HOST / PORT / DATA_DIR / PUBLIC_DIR / ADMIN_TOKEN_FILE / TZ
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8791);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
// public 就在 app.js 旁边（/opt/koubo-review/server/public）。早先写成 '..', 会解析到
// /opt/koubo-review/public —— 那里没有文件，服务起来能过 /healthz 但页面全 404。
const PUBLIC_DIR = process.env.PUBLIC_DIR || path.join(__dirname, 'public');
const ADMIN_TOKEN_FILE = process.env.ADMIN_TOKEN_FILE || path.join(__dirname, '..', 'admin_token');
const JOBS_DIR = path.join(DATA_DIR, 'jobs');
const INDEX_FILE = path.join(DATA_DIR, 'index.json');
// BGM 试听片段目录（2026-11-09）：ship.sh 把 skill 的 bgm/preview + bgm/library.json 同步到这里。
// 只放 45s 试听片段（约 540KB/条），**整轨不进服务器**——出片在本机跑，读的是 skill 里的 bgm/library/。
const BGM_DIR = process.env.BGM_DIR || path.join(DATA_DIR, 'bgm');
const VERSION = '1.5.0';   // 2026-11-11 审核页字幕分行前置：state.lineBreaks · cues[].wordIdxs（bundle schema 仍为 2，老包兼容）

// 版本握手（2026-11-02）：bundle 的 schema 版本必须与本服务端认识的一致。
// 以前两端对不上只静默错乱（缺字段当 undefined），现在 POST /api/jobs 当场 409 拒收。
// 复检页新增的 mode/round/finalSha 都是可选字段，不加 schema 号，故仍为 2。
const EXPECTED_BUNDLE_SCHEMA = 2;
const STARTED_AT = new Date().toISOString();

const JOB_ID_RE = /^[a-z0-9][a-z0-9_-]{7,63}$/;
const MAX_STATE_BYTES = 1024 * 1024;
// 句头/句尾默认余量，必须与 pipeline compute_keeps.js 的 DEFAULTS.padFrames 一致
const PAD_DEFAULT = 0.2;

// ── 基础工具 ───────────────────────────────────────────────
function log(...a) { console.log(new Date().toISOString(), ...a); }
function warn(...a) { console.error(new Date().toISOString(), ...a); }

function sendJSON(res, code, obj, extraHeaders) {
  const buf = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }, extraHeaders || {}));
  res.end(buf);
}

function sendText(res, code, text, headers) {
  const buf = Buffer.from(text, 'utf8');
  res.writeHead(code, Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  }, headers || {}));
  res.end(buf);
}

/** 一律用同一个 404，不区分「不存在」与「无权限」 */
function notFound(res) { sendText(res, 404, 'not found'); }

function timingSafeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a.length) return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch (e) { return false; }
}

function readJSONFile(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; }
}

/** 原子写：先写临时文件再 rename，避免读到半个 JSON */
function writeJSONAtomic(p, obj) {
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, p);
}

function isoCst(d) {
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}T` +
    `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}+08:00`;
}

// ── 任务访问 ───────────────────────────────────────────────
/** 解析 jobId + 校验 token；任何一步不过都返回 null（调用方统一 404） */
function loadJob(jobId, token) {
  if (!JOB_ID_RE.test(jobId)) return null;
  const dir = path.join(JOBS_DIR, jobId);
  const bundle = readJSONFile(path.join(dir, 'bundle.json'), null);
  if (!bundle || !bundle.jobToken) return null;
  if (!timingSafeEq(token, bundle.jobToken)) return null;
  return { jobId, dir, bundle, statePath: path.join(dir, 'review_state.json') };
}

function adminToken() {
  try {
    const t = fs.readFileSync(ADMIN_TOKEN_FILE, 'utf8').trim();
    return t || null;
  } catch (e) { return null; }
}

// ── index.json ────────────────────────────────────────────
function readIndex() {
  const idx = readJSONFile(INDEX_FILE, null);
  if (!idx || !Array.isArray(idx.jobs)) return { schemaVersion: 1, jobs: [] };
  return idx;
}

function upsertIndex(jobId, patch) {
  const idx = readIndex();
  const i = idx.jobs.findIndex(j => j.jobId === jobId);
  if (i >= 0) idx.jobs[i] = Object.assign(idx.jobs[i], patch, { jobId });
  else idx.jobs.push(Object.assign({ jobId }, patch));
  try { writeJSONAtomic(INDEX_FILE, idx); } catch (e) { warn('index 写入失败:', e.message); }
  return idx;
}

/** 首次访问时若 index 里没有，按 bundle 补登（幂等，防 M1 登记缺失） */
function ensureIndexed(job) {
  const idx = readIndex();
  if (idx.jobs.some(j => j.jobId === job.jobId)) return;
  const st = readJSONFile(job.statePath, {}) || {};
  upsertIndex(job.jobId, {
    videoName: job.bundle.videoName || '',
    title: job.bundle.title || '',
    createdAt: job.bundle.createdAt || isoCst(new Date()),
    duration: job.bundle.duration || 0,
    done: !!st.done,
    complete: !!st.complete,
    rev: st.rev || 0,
    updatedAt: st.updatedAt || job.bundle.createdAt || isoCst(new Date()),
  });
}

// ── 静态与媒体 ─────────────────────────────────────────────
function servePage(res) {
  fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err, buf) => {
    if (err) { warn('页面缺失:', err.message); return sendText(res, 503, 'page not deployed'); }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(buf);
  });
}

const STATIC_WHITELIST = {
  'words.json': 'application/json; charset=utf-8',
  'silence_periods.json': 'application/json; charset=utf-8',
  'peaks.json': 'application/json; charset=utf-8',
};

/** 前后端共用的切割算法从 public 目录发（全站一份，带版本号破缓存） */
function serveShared(res, name) {
  fs.readFile(path.join(PUBLIC_DIR, name), (err, buf) => {
    if (err) return notFound(res);
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Content-Length': buf.length,
      // no-cache（2026-10-31）：此前 max-age=3600 让手机浏览器缓存旧算法 1 小时——
      // 算法热修后用户刷新页面依然跑旧逻辑（实测「后一个字重播」修复无法到达用户）。
      // 文件仅 ~23KB，每次加载重新下载成本可忽略。
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
  });
}

function serveStatic(res, job, name) {
  const type = STATIC_WHITELIST[name];
  if (!type) return notFound(res);
  fs.readFile(path.join(job.dir, name), (err, buf) => {
    if (err) return notFound(res);
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': buf.length,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
  });
}

/** 带 Range 的文件发送（iOS 拖动进度条必需）。不带 Range 时整段返回。 */
function serveRange(req, res, filePath, contentType, cacheControl) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) return notFound(res);
    const total = st.size;
    const range = req.headers.range;
    const base = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': cacheControl || 'private, max-age=3600',
    };
    if (!range) {
      res.writeHead(200, Object.assign({ 'Content-Length': total }, base));
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(filePath).pipe(res);
    }
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!m) return sendText(res, 416, 'bad range', { 'Content-Range': `bytes */${total}` });
    let start = m[1] === '' ? null : parseInt(m[1], 10);
    let end = m[2] === '' ? null : parseInt(m[2], 10);
    if (start === null && end === null) return sendText(res, 416, 'bad range');
    if (start === null) {                 // bytes=-N 取末尾 N 字节
      start = Math.max(0, total - end);
      end = total - 1;
    } else if (end === null || end >= total) {
      end = total - 1;
    }
    if (start > end || start >= total) {
      return sendText(res, 416, 'bad range', { 'Content-Range': `bytes */${total}` });
    }
    res.writeHead(206, Object.assign({
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${total}`,
    }, base));
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath, { start, end }).pipe(res);
  });
}

/** 音频：支持 Range（iOS 拖动进度条必需）。不带 Range 时整段返回。
 *  2026-11-02：泛化为白名单 —— audio.mp3（原片，初剪页）/ final.mp3（成片，复检页）。 */
const AUDIO_WHITELIST = { 'audio.mp3': 'audio/mpeg', 'final.mp3': 'audio/mpeg' };

function serveAudio(req, res, job, fileName) {
  const name = AUDIO_WHITELIST[fileName] ? fileName : 'audio.mp3';
  return serveRange(req, res, path.join(job.dir, name), AUDIO_WHITELIST[name], 'private, max-age=3600');
}

/** BGM 试听（2026-11-09）：曲库是全站共享的一份，按 id 取 preview/<id>.mp3 */
function serveBgmPreview(req, res, id) {
  if (!/^[a-z0-9-]{1,32}$/.test(id)) return notFound(res);
  return serveRange(req, res, path.join(BGM_DIR, `${id}.mp3`), 'audio/mpeg', 'private, max-age=86400');
}

/** BGM 曲库清单：页面据此渲染选曲面板。文件不存在时给空库，页面自动隐藏面板。 */
function serveBgmIndex(res) {
  const lib = readJSONFile(path.join(BGM_DIR, 'library.json'), null);
  const tracks = (lib && Array.isArray(lib.tracks)) ? lib.tracks.map(t => ({
    id: t.id, name: t.name, mood: t.mood || '', en: t.en || '',
    dur: t.dur || 0, previewSeconds: t.previewSeconds || 0,
    volume: t.volume || 0,
  })) : [];
  return sendJSON(res, 200, {
    version: (lib && lib.version) || 0,
    license: (lib && lib.license) || null,
    tracks,
  });
}

// ── 请求体 ─────────────────────────────────────────────────
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('body too large'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * 页面定版字幕分行（2026-11-11）：[[wordIdx,...], ...]，每行一组 words.json 原词下标。
 * 只做结构校验，不校验下标是否真的存在（服务端没有词表，出片端映射时会跳过无效下标）。
 * 空数组要沿用上次的值：老客户端 / 老审核包不带词下标，一次保存不能把断句清空。
 */
function normLineBreaks(v, prev) {
  const fallback = (prev && Array.isArray(prev.lineBreaks)) ? prev.lineBreaks : [];
  if (!Array.isArray(v)) return fallback;
  const rows = v.slice(0, 3000).map(row => Array.isArray(row)
    ? row.filter(x => Number.isInteger(x) && x >= 0 && x < 1000000).slice(0, 300)
    : null).filter(r => r && r.length);
  return rows.length ? rows : fallback;
}

/** 状态字段校验与归一（拒绝脏数据写盘） */
function normalizeState(body, prev, jobId) {
  const isArr = Array.isArray;
  const nums = v => (isArr(v) ? v.filter(x => Number.isInteger(x) && x >= 0) : []);
  const st = {
    schemaVersion: 2,
    jobId,
    rev: (prev && Number.isInteger(prev.rev) ? prev.rev : 0) + 1,
    updatedAt: isoCst(new Date()),
    finalSelected: nums(body.finalSelected),
    keptGaps: nums(body.keptGaps),
    manualCuts: nums(body.manualCuts),
    edgeOverrides: isArr(body.edgeOverrides) ? body.edgeOverrides
      .filter(e => e && Number.isFinite(e.origCenter) && Number.isFinite(e.start) && Number.isFinite(e.end))
      .map(e => ({ origCenter: e.origCenter, start: e.start, end: e.end })) : [],
    opts: {
      padStart: Number.isFinite(body.opts && body.opts.padStart) ? body.opts.padStart : PAD_DEFAULT,
      padEnd: Number.isFinite(body.opts && body.opts.padEnd) ? body.opts.padEnd : PAD_DEFAULT,
    },
    corrections: {},
    finalCuts: null,
    // 2026-11-11：用户在审核页审过/改过的字幕分行，出片端据此原样换行
    lineBreaks: normLineBreaks(body.lineBreaks, prev),
    lastPos: Number.isFinite(body.lastPos) && body.lastPos >= 0 ? +body.lastPos.toFixed(1) : 0,
    // 封面文案（2026-11-09）：用户在审核页自己改，回灌时按这段字重做封面。
    // 没传就沿用上次的值（老客户端不会带这个字段，不能让保存一次就清空）。
    coverTitle: typeof body.coverTitle === 'string'
      ? body.coverTitle.replace(/\s+/g, ' ').trim().slice(0, 120)
      : ((prev && prev.coverTitle) || ''),
    // BGM（2026-11-09）：页面选的曲库 id，'random' = 交给出片端随机挑。
    // 与 coverTitle 同理：老客户端不带这个字段，不能一保存就清空上次的选择。
    bgm: typeof body.bgm === 'string' && /^([a-z0-9-]{1,32}|random|)$/.test(body.bgm.trim())
      ? body.bgm.trim()
      : ((prev && typeof prev.bgm === 'string') ? prev.bgm : ''),
    done: !!body.done,
    complete: !!(prev && prev.complete),   // complete 只由回灌置位，页面无权改
    completedAt: (prev && prev.completedAt) || null,
  };

  // corrections：词下标 → 正字（多词合并时其余词为空串，语义见 §4.3）
  if (body.corrections && typeof body.corrections === 'object') {
    for (const [key, v] of Object.entries(body.corrections)) {
      if (!/^\d{1,6}$/.test(key)) continue;
      if (typeof v !== 'string' || v.length > 40) continue;
      st.corrections[key] = v;
    }
  }

  // finalCuts：统一存 [{start,end}]；[] 视为非法（页面算空了），落 null 让后端重算
  if (isArr(body.finalCuts)) {
    const cuts = body.finalCuts
      .map(c => {
        if (isArr(c) && c.length === 2) return { start: +c[0], end: +c[1] };
        if (c && Number.isFinite(c.start) && Number.isFinite(c.end)) return { start: +c.start, end: +c.end };
        return null;
      })
      .filter(c => c && c.end > c.start && c.end - c.start >= 0.02)
      .sort((a, b) => a.start - b.start);
    st.finalCuts = cuts.length ? cuts : null;
  }
  return st;
}

function initialFromBundle(job) {
  const b = job.bundle || {};
  const ini = b.initial || {};
  return {
    schemaVersion: 2,
    jobId: job.jobId,
    rev: 0,
    updatedAt: b.createdAt || isoCst(new Date()),
    finalSelected: Array.isArray(ini.deletedWordIdx) ? ini.deletedWordIdx.slice() : [],
    keptGaps: [],
    manualCuts: [],
    edgeOverrides: [],
    opts: {
      padStart: (ini.cutOpts && ini.cutOpts.padStart) || PAD_DEFAULT,
      padEnd: (ini.cutOpts && ini.cutOpts.padEnd) || PAD_DEFAULT,
    },
    corrections: {},
    finalCuts: null,
    lastPos: 0,
    // 2026-11-11：首访（state 还没建）从 bundle 拿初始分行，页面立刻能预览
    lineBreaks: Array.isArray(ini.subtitleLineBreaks) ? ini.subtitleLineBreaks : [],
    // 2026-11-09：bundle 里带的默认 BGM（打包时随机挑的），页面首访就能看到「这条配的哪首」
    bgm: (b.bgm && typeof b.bgm.selected === 'string') ? b.bgm.selected : '',
    coverTitle: b.coverTitle || '',
    done: false,
    complete: false,
    completedAt: null,
  };
}

// ── 路由 ───────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { return notFound(res); }
  const pathname = url.pathname;
  const k = url.searchParams.get('k') || '';

  if (pathname === '/healthz') return sendText(res, 200, 'ok');

  // 版本握手（2026-11-02）：页面与管线都靠它确认"线上跑的是哪一版"。
  // ship.sh 冒烟会读它，两侧 appVersion 不一致就说明部署没生效。
  if (pathname === '/api/version') {
    return sendJSON(res, 200, {
      app: VERSION,
      bundleSchema: EXPECTED_BUNDLE_SCHEMA,
      node: process.version,
      startedAt: STARTED_AT,
    });
  }

  // 前后端共用的切割算法：公共资源，不含任务数据，故不校验 token
  if (pathname === '/shared/compute_keeps.js') return serveShared(res, 'compute_keeps.js');

  // ── 管理接口 ──
  if (pathname === '/api/jobs') {
    const at = adminToken();
    if (!at || !timingSafeEq(k, at)) return notFound(res);
    if (req.method === 'GET') return sendJSON(res, 200, readIndex());
    if (req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req, 64 * 1024)); } catch (e) { return sendText(res, 400, 'bad json'); }
      const jobId = String(body.jobId || '');
      if (!JOB_ID_RE.test(jobId)) return sendText(res, 400, 'bad jobId');
      const dir = path.join(JOBS_DIR, jobId);
      const bundle = readJSONFile(path.join(dir, 'bundle.json'), null);
      if (!bundle) return sendText(res, 404, 'job not found on disk');
      // 版本握手（2026-11-02）：bundle 的 schema 必须与页面/服务端认识的一致。
      // 以前两端对不上只会静默渲染错乱（缺字段当 undefined），现在当场拒收并说明原因。
      const bs = bundle.bundleSchema != null ? bundle.bundleSchema : bundle.schemaVersion;
      if (bs != null && Number(bs) !== EXPECTED_BUNDLE_SCHEMA) {
        return sendText(res, 409,
          `bundle schema ${bs} 与本机服务端（${EXPECTED_BUNDLE_SCHEMA}）不一致：` +
          '审核页版本落后，先在 skill 仓跑 deploy/ship.sh 重新部署，再重建审核包');
      }
      ensureIndexed({ jobId, dir, bundle, statePath: path.join(dir, 'review_state.json') });
      return sendJSON(res, 200, { ok: true, jobId });
    }
    return sendText(res, 405, 'method not allowed');
  }

  // POST /api/complete  置「已回灌」标记（仅 agent 用 admin_token；页面侧无从置位）
  if (pathname === '/api/complete') {
    const at = adminToken();
    if (!at || !timingSafeEq(k, at)) return notFound(res);
    if (req.method !== 'POST') return sendText(res, 405, 'method not allowed');
    let body;
    try { body = JSON.parse(await readBody(req, 64 * 1024)); } catch (e) { return sendText(res, 400, 'bad json'); }
    const jobId = String(body.jobId || '');
    if (!JOB_ID_RE.test(jobId)) return sendText(res, 400, 'bad jobId');
    const dir = path.join(JOBS_DIR, jobId);
    const bundle = readJSONFile(path.join(dir, 'bundle.json'), null);
    if (!bundle) return sendText(res, 404, 'job not found on disk');
    const statePath = path.join(dir, 'review_state.json');
    const prev = readJSONFile(statePath, null) || initialFromBundle({ jobId, dir, bundle, statePath });
    const complete = body.complete !== false;            // 默认置 true
    const now = isoCst(new Date());
    const next = Object.assign({}, prev, {
      complete,
      completedAt: complete ? now : null,
      updatedAt: now,
    });
    try { writeJSONAtomic(statePath, next); } catch (e) {
      warn('complete 写入失败:', e.message);
      return sendText(res, 500, 'write failed');
    }
    upsertIndex(jobId, { complete, rev: next.rev || 0, updatedAt: now, done: next.done });
    // 回灌完成：顺手把渲染请求标记为已完成（页面靠它显示「已出片」）
    if (complete) {
      const rp = path.join(dir, 'render_request.json');
      const r = readJSONFile(rp, null);
      if (r) {
        try { writeJSONAtomic(rp, Object.assign({}, r, { doneAt: now, failed: null, message: null })); }
        catch (e) { warn('render_request 收尾失败:', e.message); }
      }
    }
    log('complete', jobId, complete);
    return sendJSON(res, 200, { ok: true, jobId, complete, completedAt: next.completedAt });
  }

  // GET /api/pending —— 本机 watcher 轮询：哪些任务已被页面点了「出片」但没人接手
  if (pathname === '/api/pending') {
    const at = adminToken();
    if (!at || !timingSafeEq(k, at)) return notFound(res);
    if (req.method !== 'GET') return sendText(res, 405, 'method not allowed');
    const pending = [];
    for (const j of readIndex().jobs) {
      if (j.complete) continue;
      const r = readJSONFile(path.join(JOBS_DIR, j.jobId, 'render_request.json'), null);
      // failed 的不要再发给本机：以前没排掉，失败一次就被每 20 秒重新领一次，
      // 页面还在后台刷就变成无限重试（2026-11-09 实测 no-video 那条刷了 3 轮）。
      // 要重试必须在页面点「重新出片」——那个 POST 会把 failed 清空。
      if (!r || !r.requestedAt || r.doneAt || r.startedAt || r.failed) continue;
      pending.push({ jobId: j.jobId, title: j.title || '', requestedAt: r.requestedAt, rev: r.rev || 0 });
    }
    pending.sort((a, b) => String(a.requestedAt).localeCompare(String(b.requestedAt)));
    return sendJSON(res, 200, { pending });
  }

  // GET /api/publish-pending —— 本机 watcher 轮询：页面点了「发布」但还没人接手
  //   与 /api/pending 的区别：出片靠 index.complete 判，发布不能——出过片的任务
  //   complete 恒为 true，发布是它的下一步，只能看 publish_request.json 自己的时间戳。
  if (pathname === '/api/publish-pending') {
    const at = adminToken();
    if (!at || !timingSafeEq(k, at)) return notFound(res);
    if (req.method !== 'GET') return sendText(res, 405, 'method not allowed');
    const pending = [], inflight = [];
    for (const j of readIndex().jobs) {
      const p = readJSONFile(path.join(JOBS_DIR, j.jobId, 'publish_request.json'), null);
      if (!p || !p.requestedAt || p.doneAt || p.failed) continue;
      // 已接手但没回报的也带上：watcher 用它做「25 分钟没回音」的超时看门狗，
      // 否则 Agent 卡在浏览器登录态时页面会一直显示「正在发布」。
      if (p.startedAt) inflight.push({ jobId: j.jobId, title: j.title || '', startedAt: p.startedAt, stage: p.stage || null });
      else pending.push({ jobId: j.jobId, title: j.title || '', requestedAt: p.requestedAt, rev: p.rev || 0 });
    }
    pending.sort((a, b) => String(a.requestedAt).localeCompare(String(b.requestedAt)));
    return sendJSON(res, 200, { pending, inflight });
  }

  // POST /api/publish-state —— watcher / Agent 回报发布接手、阶段、完成、失败
  //   stage: 'preflight' | 'publish'（页面据此显示「正在预检 / 正在上传」）
  if (pathname === '/api/publish-state') {
    const at = adminToken();
    if (!at || !timingSafeEq(k, at)) return notFound(res);
    if (req.method !== 'POST') return sendText(res, 405, 'method not allowed');
    let body;
    try { body = JSON.parse(await readBody(req, 32 * 1024)); } catch (e) { return sendText(res, 400, 'bad json'); }
    const jid = String(body.jobId || '');
    if (!JOB_ID_RE.test(jid)) return sendText(res, 400, 'bad jobId');
    const dir = path.join(JOBS_DIR, jid);
    if (!readJSONFile(path.join(dir, 'bundle.json'), null)) return sendText(res, 404, 'job not found on disk');
    const pp = path.join(dir, 'publish_request.json');
    const next = Object.assign({ requestedAt: isoCst(new Date()) }, readJSONFile(pp, null) || {});
    if (body.startedAt) { next.startedAt = isoCst(new Date()); next.failed = null; next.message = null; }
    if (body.stage) next.stage = String(body.stage).slice(0, 32);
    if (body.doneAt) { next.doneAt = isoCst(new Date()); next.failed = null; next.stage = 'done'; }
    if (body.failed) {
      next.failed = String(body.failed).slice(0, 64);
      next.message = String(body.message || '').slice(0, 800);
      next.stage = 'failed';
      // doneAt 要留着：它标记「这条曾经发出去过」，页面靠它区分「没发过」和「发过又失败」。
      // 前端判定顺序跟出片一样，failed 优先于 doneAt。
    }
    if (body.message && !body.failed && !body.startedAt) next.message = String(body.message).slice(0, 800);
    try { writeJSONAtomic(pp, next); } catch (e) { return sendText(res, 500, 'write failed'); }
    return sendJSON(res, 200, { ok: true, state: next });
  }

  // POST /api/render-state —— watcher 回报接手/完成/失败（body: {jobId, startedAt|doneAt|failed, message}）
  if (pathname === '/api/render-state') {
    const at = adminToken();
    if (!at || !timingSafeEq(k, at)) return notFound(res);
    if (req.method !== 'POST') return sendText(res, 405, 'method not allowed');
    let body;
    try { body = JSON.parse(await readBody(req, 32 * 1024)); } catch (e) { return sendText(res, 400, 'bad json'); }
    const jid = String(body.jobId || '');
    if (!JOB_ID_RE.test(jid)) return sendText(res, 400, 'bad jobId');
    const dir = path.join(JOBS_DIR, jid);
    if (!readJSONFile(path.join(dir, 'bundle.json'), null)) return sendText(res, 404, 'job not found on disk');
    const rp = path.join(dir, 'render_request.json');
    const next = Object.assign({ requestedAt: isoCst(new Date()) }, readJSONFile(rp, null) || {});
    // 时间戳由服务器盖章（统一 +08:00，免得客户端时区不同时页面上看不懂）
    if (body.startedAt) { next.startedAt = isoCst(new Date()); next.failed = null; next.message = null; }
    if (body.doneAt) { next.doneAt = isoCst(new Date()); next.failed = null; next.message = null; }
    if (body.failed) { next.failed = String(body.failed); next.message = String(body.message || '').slice(0, 500); }
    try { writeJSONAtomic(rp, next); } catch (e) { return sendText(res, 500, 'write failed'); }
    return sendJSON(res, 200, { ok: true, state: next });
  }

  // ── /r/:jobId/... ──
  const m = /^\/r\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!m) return notFound(res);
  const jobId = decodeURIComponent(m[1]);
  const rest = m[2] || '/';

  const job = loadJob(jobId, k);
  if (!job) return notFound(res);
  ensureIndexed(job);

  if (rest === '/' || rest === '') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'method not allowed');
    return servePage(res);
  }

  if (rest === '/api/bundle') {
    const safe = Object.assign({}, job.bundle);
    delete safe.jobToken;              // token 不回到页面（页面已持有）

    // 2026-11-09：封面图换图后浏览器还在用旧缓存（frames 带 max-age=86400）。
    // 给页面一个随文件变动的时间戳，拼成 ?v=… 就能强制重新拉。
    try {
      const cov = safe.frames && safe.frames.cover;
      if (cov) {
        const st = fs.statSync(path.join(job.dir, 'frames', cov));
        safe.coverVersion = Math.round(st.mtimeMs);
      }
    } catch (e) { /* 没图就算了 */ }

    // 2026-11-09：老链接（初审 / -f1）的包里没有候选文案，页面就只剩一个空输入框。
    // 同一条片子的新版包里有，就地借过来——她点哪个链接都能看到三条候选。
    if (!Array.isArray(safe.coverCandidates) || !safe.coverCandidates.length) {
      const base = String(job.jobId).split('-')[0];
      for (const j of readIndex().jobs) {
        if (j.jobId === job.jobId || String(j.jobId).split('-')[0] !== base) continue;
        const b = readJSONFile(path.join(JOBS_DIR, j.jobId, 'bundle.json'), null);
        const list = (b && Array.isArray(b.coverCandidates)) ? b.coverCandidates : null;
        if (list && list.length) {
          safe.coverCandidates = list;
          if (!safe.coverTitle) safe.coverTitle = b.coverTitle || '';
          break;
        }
      }
    }
    // 队列位置（「第 N 条 · 共 M 条」），按 createdAt 升序
    // test:true 的任务（开发期试点片、回归样本）不占号，否则用户会看到「第 2 条/共 2 条」
    // 这种莫名其妙的编号——她明明只传了一条
    const jobs = readIndex().jobs.filter(j => !j.test)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const at = jobs.findIndex(j => j.jobId === job.jobId);
    safe.queue = { index: at >= 0 ? at + 1 : 1, total: Math.max(1, jobs.length) };
    return sendJSON(res, 200, safe);
  }

  if (rest === '/api/state') {
    if (req.method === 'GET') {
      return sendJSON(res, 200, readJSONFile(job.statePath, null) || initialFromBundle(job));
    }
    if (req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req, MAX_STATE_BYTES)); } catch (e) {
        return sendText(res, e.code === 413 ? 413 : 400, 'bad json');
      }
      const prev = readJSONFile(job.statePath, null) || initialFromBundle(job);
      const clientRev = Number.isInteger(body.rev) ? body.rev : -1;
      const serverRev = Number.isInteger(prev.rev) ? prev.rev : 0;
      if (clientRev !== serverRev) {
        return sendJSON(res, 409, { error: 'rev_mismatch', rev: serverRev, state: prev });
      }
      const next = normalizeState(body, prev, jobId);
      try {
        writeJSONAtomic(job.statePath, next);
      } catch (e) {
        warn('state 写入失败:', e.message);
        return sendText(res, 500, 'write failed');
      }
      upsertIndex(jobId, { rev: next.rev, updatedAt: next.updatedAt, done: next.done, complete: next.complete });
      return sendJSON(res, 200, { ok: true, rev: next.rev, updatedAt: next.updatedAt });
    }
    return sendText(res, 405, 'method not allowed');
  }

  // /api/approve —— 成片复检页「这版可以了」（2026-11-02）
  //   语义：用户听过成片、认可当前这一版，不需要再渲染。
  //   落盘 approve_request.json（不碰 review_state，不改 keeps，不进渲染队列），
  //   本机 watcher / Agent 读到后把台账置 approved，等群里说「发布」。
  if (rest === '/api/approve') {
    const ap = path.join(job.dir, 'approve_request.json');
    if (req.method === 'GET') return sendJSON(res, 200, readJSONFile(ap, null) || {});
    if (req.method !== 'POST') return sendText(res, 405, 'method not allowed');
    let body = {};
    try { const raw = await readBody(req, 8 * 1024); body = raw ? JSON.parse(raw) : {}; } catch (e) { body = {}; }
    const rec = {
      approvedAt: isoCst(new Date()),
      jobId,
      round: readJSONFile(path.join(job.dir, 'bundle.json'), {}).round || 1,
      note: String(body.note || '').slice(0, 500),
      ua: String(req.headers['user-agent'] || '').slice(0, 200),
    };
    try { writeJSONAtomic(ap, rec); } catch (e) {
      warn('approve 写入失败:', e.message);
      return sendText(res, 500, 'write failed');
    }
    log(`[approve] ${jobId} 第 ${rec.round} 版已认可`);
    return sendJSON(res, 200, { ok: true, approvedAt: rec.approvedAt });
  }

  // /api/render —— 页面「改好了，出片」：提交渲染请求 / 查进度
  //   页面点按钮 → 写 render_request.json → 本机 watcher 轮询 /api/pending 接手跑 apply_review
  //   （服务器在云上、管线在本机 NAT 后面，谁也调不动谁，只能靠这条单向请求 + 轮询）
  if (rest === '/api/render') {
    const rp = path.join(job.dir, 'render_request.json');
    if (req.method === 'GET') {
      const r = readJSONFile(rp, null) || {};
      const idx = readIndex().jobs.find(j => j.jobId === jobId) || {};
      return sendJSON(res, 200, {
        requested: !!r.requestedAt,
        requestedAt: r.requestedAt || null,
        startedAt: r.startedAt || null,
        doneAt: r.doneAt || null,
        failed: r.failed || null,
        message: r.message || null,
        complete: !!idx.complete,
      });
    }
    if (req.method === 'POST') {
      let body = {};
      try { const raw = await readBody(req, 8 * 1024); body = raw ? JSON.parse(raw) : {}; } catch (e) { body = {}; }
      const prev = readJSONFile(rp, null) || {};
      // 被门禁打回（failed）后页面按钮会变「重新出片」，这时 doneAt 仍然为真——
      // 如果还按 doneAt 拦成 already:'done'，用户点一百次也重跑不了（2026-11-09 修）。
      const retry = !!prev.failed;
      if (!retry && prev.doneAt) return sendJSON(res, 200, { ok: true, already: 'done', doneAt: prev.doneAt });
      if (!retry && prev.startedAt) return sendJSON(res, 200, { ok: true, already: 'running', startedAt: prev.startedAt });
      const now = isoCst(new Date());
      const next = {
        requestedAt: now,
        rev: Number.isInteger(body.rev) ? body.rev : 0,
        startedAt: null, doneAt: null, failed: null, message: null,
      };
      try { writeJSONAtomic(rp, next); } catch (e) { return sendText(res, 500, 'write failed'); }
      // 重排必须同时把 index 的 complete 抹掉：apply_review 出片时会顺手调 /api/complete，
      // 而 /api/pending 第一行就是 `if (j.complete) continue`——不清这个标记，
      // 请求写进去了本机也永远不会来领活。
      upsertIndex(jobId, retry ? { renderRequestedAt: now, complete: false, retriedFrom: prev.failed } : { renderRequestedAt: now });
      log('render requested', jobId, 'rev=' + next.rev, retry ? `（重排：上次 ${prev.failed}）` : '');
      return sendJSON(res, 200, { ok: true, requestedAt: now, retry });
    }
    return sendText(res, 405, 'method not allowed');
  }

  // /api/publish —— 复检页「发布」（2026-11-09）
  //   语义与「群里说一声发布」完全一致：本机 watcher 领活 → preflight.sh 预检 →
  //   唤醒 Agent 跑三平台（抖音预填 / 小红书·视频号存草稿）。
  //   页面只负责提交请求 + 轮询进度，发布动作永远在本机 Mac 上执行。
  if (rest === '/api/publish') {
    const pp = path.join(job.dir, 'publish_request.json');
    if (req.method === 'GET') {
      const p = readJSONFile(pp, null) || {};
      return sendJSON(res, 200, {
        requested: !!p.requestedAt,
        requestedAt: p.requestedAt || null,
        startedAt: p.startedAt || null,
        stage: p.stage || null,
        doneAt: p.doneAt || null,
        failed: p.failed || null,
        message: p.message || null,
      });
    }
    if (req.method === 'POST') {
      let body = {};
      try { const raw = await readBody(req, 8 * 1024); body = raw ? JSON.parse(raw) : {}; } catch (e) { body = {}; }
      const bd = readJSONFile(path.join(job.dir, 'bundle.json'), {});
      // 已作废的版本不许发：用户手里可能还开着旧标签页，点下去就发错了片子
      if (bd.superseded) return sendJSON(res, 409, { error: 'superseded', round: bd.round || 1 });
      const prev = readJSONFile(pp, null) || {};
      const retry = !!prev.failed;
      if (!retry && prev.doneAt) return sendJSON(res, 200, { ok: true, already: 'done', doneAt: prev.doneAt });
      if (!retry && prev.startedAt) return sendJSON(res, 200, { ok: true, already: 'running', startedAt: prev.startedAt });
      const now = isoCst(new Date());
      const next = {
        requestedAt: now,
        rev: Number.isInteger(body.rev) ? body.rev : 0,
        startedAt: null, stage: null, doneAt: null, failed: null, message: null,
        // 记一下这一版是第几轮、哪个成片，发布记录和复检页对得上
        round: readJSONFile(path.join(job.dir, 'bundle.json'), {}).round || 1,
        finalSha: (readJSONFile(path.join(job.dir, 'bundle.json'), {}).finalSha) || null,
      };
      try { writeJSONAtomic(pp, next); } catch (e) { return sendText(res, 500, 'write failed'); }
      log('publish requested', jobId, `rev=${next.rev}`, retry ? `（重发：上次 ${prev.failed}）` : '');
      return sendJSON(res, 200, { ok: true, requestedAt: now, retry });
    }
    return sendText(res, 405, 'method not allowed');
  }

  // sendBeacon：只落盘，不回包体（浏览器不读响应）
  if (rest === '/api/beacon' && req.method === 'POST') {
    const raw = await readBody(req, MAX_STATE_BYTES).catch(() => '');
    let body = null;
    try { body = JSON.parse(raw); } catch (e) { /* 忽略坏包 */ }
    if (body) {
      const prev = readJSONFile(job.statePath, null) || initialFromBundle(job);
      const clientRev = Number.isInteger(body.rev) ? body.rev : -1;
      const serverRev = Number.isInteger(prev.rev) ? prev.rev : 0;
      if (clientRev === serverRev) {
        const next = normalizeState(body, prev, jobId);
        try {
          writeJSONAtomic(job.statePath, next);
          upsertIndex(jobId, { rev: next.rev, updatedAt: next.updatedAt, done: next.done });
        } catch (e) { warn('beacon 写入失败:', e.message); }
      }
    }
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (rest === '/audio.mp3' || rest === '/audio') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'method not allowed');
    return serveAudio(req, res, job, 'audio.mp3');
  }

  // 成片复检页的音源（2026-11-02）：从 4K 成片抽出的真实成片音频
  if (rest === '/final.mp3' || rest === '/final') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'method not allowed');
    return serveAudio(req, res, job, 'final.mp3');
  }

  if (rest.startsWith('/bgm/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'method not allowed');
    const tailSeg = rest.slice('/bgm/'.length);
    if (tailSeg === 'index.json') return serveBgmIndex(res);
    const mm = /^([a-z0-9-]{1,32})\.mp3$/.exec(tailSeg);
    if (!mm) return notFound(res);
    return serveBgmPreview(req, res, mm[1]);
  }

  if (rest.startsWith('/frames/')) {
    const name = rest.slice('/frames/'.length);
    if (!/^[a-z0-9._-]{1,64}$/i.test(name) || name.includes('..')) return notFound(res);
    const p = path.join(job.dir, 'frames', name);
    return fs.stat(p, (e0, st) => {
      if (e0) return notFound(res);
      const etag = '"' + Math.round(st.mtimeMs).toString(36) + '-' + st.size.toString(36) + '"';
      // 2026-11-09：原来 max-age=86400，封面重做后手机上要等一天才换。
      // 改成 no-cache + ETag：每次带条件请求，没变就 304（省流量），变了立刻拿新图。
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { 'ETag': etag, 'Cache-Control': 'private, no-cache' });
        return res.end();
      }
      return fs.readFile(p, (err, buf) => {
        if (err) return notFound(res);
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': buf.length,
          'Cache-Control': 'private, no-cache',
          'ETag': etag,
        });
        res.end(buf);
      });
    });
  }

  const name = rest.replace(/^\//, '');
  if (name === 'compute_keeps.js') return serveShared(res, 'compute_keeps.js');
  if (STATIC_WHITELIST[name]) return serveStatic(res, job, name);

  return notFound(res);
});

// ── 启动 ───────────────────────────────────────────────────
fs.mkdirSync(JOBS_DIR, { recursive: true });

server.keepAliveTimeout = 65 * 1000;
server.headersTimeout = 70 * 1000;
server.requestTimeout = 120 * 1000;

server.listen(PORT, HOST, () => {
  log(`[koubo-review] v${VERSION} on http://${HOST}:${PORT}`);
  log(`[koubo-review] DATA_DIR=${DATA_DIR}`);
  log(`[koubo-review] PUBLIC_DIR=${PUBLIC_DIR}`);
  log(`[koubo-review] admin=${adminToken() ? 'enabled' : 'disabled(缺 admin_token)'}`);
});

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

server.on('error', (e) => {
  warn('server error:', e && e.stack ? e.stack : e);
  process.exit(1);
});

function shutdown(sig) {
  log(`${sig} received, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', e => warn('unhandledRejection:', e));
