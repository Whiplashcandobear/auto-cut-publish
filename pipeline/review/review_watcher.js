#!/usr/bin/env node
/**
 * review_watcher.js —— 本机常驻：把「用户在页面上点了出片」的任务接着跑完
 *
 * 为什么需要它：审核页在云上（127.0.0.1:8793），管线在本机 Mac 的 NAT 后面，
 * 服务器没有反向通道能把「出片」这个动作推给本机。所以做成单向请求 + 轮询：
 *   页面 POST /r/:jobId/api/render  →  服务器写 render_request.json
 *   本脚本 GET /api/pending        →  领活 → 跑 apply_review → 回报结果
 *
 * 每轮对每个待办：
 *   1) POST /api/render-state {startedAt}     页面显示「正在出片…」
 *   2) node apply_review.js --job <id> --ws <工作区> --video <源视频>
 *   3) 成功 → /api/complete（apply_review 自己会调）+ render-state {doneAt} + notify_review --done
 *      失败 → render-state {failed, message}，页面显示原因
 *
 * 用法:
 *   node review_watcher.js               常驻（每 20s 一轮）
 *   node review_watcher.js --once        跑一轮就退（测试用）
 *   node review_watcher.js --interval 30 改轮询间隔
 *   node review_watcher.js --dry-run     apply_review 也带 --dry-run（不真渲染，验管道用）
 *   node review_watcher.js --verbose     打印每轮结果（默认只打有事发生的）
 *   node review_watcher.js --qc-only <工作区>  只验交付前体检门禁（不发请求、不改状态）
 *                                     退出码 0 放行 / 3 被 FAIL 拦下
 *
 * 退出码：0 正常；1 已有实例在跑 / 配置缺失
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SKILL_ROOT = path.resolve(__dirname, '..', '..');
const APPLY = path.join(SKILL_ROOT, 'pipeline', 'review', 'apply_review.js');
const NOTIFY = path.join(SKILL_ROOT, 'pipeline', 'review', 'notify_review.js');
const FINAL_BUNDLE = path.join(SKILL_ROOT, 'pipeline', 'review', 'build_final_bundle.js');
const QC = path.join(SKILL_ROOT, 'pipeline', 'qc.py');
const VENV_PY = path.join(SKILL_ROOT, '.venv', 'bin', 'python');
const HOME = os.homedir();
const PROFILE = path.join(HOME, '.koubo');
const TOKEN_FILE = path.join(PROFILE, 'koubo_admin_token');
const LEDGER = path.join(PROFILE, 'review_jobs.json');
const LOCK = path.join(PROFILE, 'review_watcher.lock');
const LOG = path.join(PROFILE, 'review_watcher.log');
const BASE = process.env.REVIEW_BASE || 'http://127.0.0.1:8793';

// ── 发布（2026-11-09）──────────────────────────────────────
// 复检页「发布」按钮的落地端。行为与「群里说一声发布」完全一致：
//   preflight.sh 预检（脚本，确定性，页面立刻能看到缺什么）
//   → 唤醒 Agent 跑三平台（抖音预填 / 小红书·视频号存草稿）
// 为什么不整段交给脚本：平台短标题必须 Agent 读飞书标题+正文自己写
// （脚本硬切会切出「是打开了我的慧眼」这种残句，见 references/publish.md）。
const PREFLIGHT = path.join(SKILL_ROOT, 'pipeline', 'publish', 'preflight.sh');
const PUBLISH_ALL = path.join(SKILL_ROOT, 'pipeline', 'publish', 'run_publish_all.sh');
// 2026-11-10：25 分钟实测会误报（三平台各传 1.7GB + 逐张核对截图跑了 30 分钟，
// 页面已经显示「发布超时，本机没回音」，实际 2 分钟后才真的发完）。放长到 40 分钟。
const PUBLISH_TIMEOUT_MS = Number(process.env.KOUBO_PUBLISH_TIMEOUT_MIN || 40) * 60 * 1000;

// 2026-11-09：watcher 是 launchd 常驻进程，PATH 只有 /usr/bin:/bin。
// apply_review 已吃过「裸 node / 裸 ffprobe」的亏，QC 子进程统一注入完整 PATH。
const SUB_ENV = Object.assign({}, process.env, {
  PATH: [
    path.dirname(process.execPath),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
    process.env.PATH || '',
  ].join(path.delimiter),
});
const QC_GATE = process.env.KOUBO_QC_GATE !== '0';   // 应急回退：=0 关闭门禁

const argv = process.argv.slice(2);
const opt = { once: false, interval: 20, dryRun: false, verbose: false, qcOnly: null };
for (let i = 0; i < argv.length; i++) {
  switch (argv[i]) {
    case '--once': opt.once = true; break;
    case '--qc-only': opt.qcOnly = argv[++i] || ''; break;   // 只跑门禁体检，不领活、不回报服务器
    case '--interval': opt.interval = Math.max(5, parseInt(argv[++i], 10) || 20); break;
    case '--dry-run': opt.dryRun = true; break;
    case '--verbose': opt.verbose = true; break;
    case '-h': case '--help':
      console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^\/\*\*?/, '').replace(/^\s*\* ?/gm, '').trim());
      process.exit(0);
    default: console.error(`未知参数: ${argv[i]}`); process.exit(1);
  }
}

// ── 日志：常驻进程必须留痕，否则出问题没法查 ──────────────
let LOG_TO_FILE = true;   // --qc-only 离线验门禁时不污染常驻日志
function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  if (LOG_TO_FILE) {
    try { fs.appendFileSync(LOG, line + '\n'); } catch (e) { /* 日志失败不影响主流程 */ }
  }
}

async function api(pathname, init) {
  const tok = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  const sep = pathname.includes('?') ? '&' : '?';
  const url = `${BASE}${pathname}${sep}k=${encodeURIComponent(tok)}`;
  // Connection:close —— 渲染几分钟 spawnSync 阻塞期间 keep-alive 连接会被服务端关掉，
  // 复用死连接发 POST 会立即 fetch failed（POST 不自动重试），所以干脆不复用。
  const opts = Object.assign({}, init, { headers: Object.assign({ Connection: 'close' }, (init && init.headers) || {}) });
  let lastErr;
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(url, opts);
      const text = await r.text();
      if (!r.ok) throw new Error(`${r.status} ${text.slice(0, 200)}`);
      try { return JSON.parse(text); } catch (e) { return {}; }
    } catch (e) {
      lastErr = e;
      if (i === 0) await new Promise((s) => setTimeout(s, 800));   // 网络抖动重试一次
    }
  }
  throw lastErr;
}

function readLedger() {
  try { const a = JSON.parse(fs.readFileSync(LEDGER, 'utf8')); return Array.isArray(a) ? a : []; }
  catch (e) { return []; }
}

/** 台账里只有 videoName，源视频按约定找 ~/Movies/原片/<名字>.mp4|mov */
function resolveVideo(rec) {
  if (rec.video && fs.existsSync(rec.video)) return rec.video;
  // 2026-11-09：复检任务（jobId 带 -fN）的 videoName 是成片名「成片_xxx_4K」，不是源片名。
  // 老台账没有 video/sourceVideoName 字段，靠 parentJobId/去掉 -fN 回查父任务兜一层，
  // 否则「再改一版」必然 no-video。
  const base = String(rec.jobId || '').replace(/-f\d+$/, '');
  const parentId = base !== rec.jobId ? base : (rec.parentJobId || '');
  const parent = parentId ? readLedger().find((r) => r.jobId === parentId) : null;
  if (parent) {
    if (parent.video && fs.existsSync(parent.video)) return parent.video;
  }
  const name = rec.sourceVideoName || (parent && parent.videoName) || rec.videoName;
  // 收件站方案：源视频由接片管线落在工作区上级的「素材/」目录（inbox → 素材/ → 剪口播/）
  const dirs = [
    rec.localWs ? path.join(path.dirname(rec.localWs), '素材') : null,
    path.join(HOME, 'Desktop', 'output', 'inbox'),
    path.join(HOME, 'Movies', '原片'), path.join(HOME, 'Movies'), path.join(HOME, 'Desktop'),
  ].filter(Boolean);
  const exts = ['.mp4', '.mov', '.MP4', '.MOV'];
  for (const d of dirs) for (const e of exts) {
    const p = path.join(d, name + e);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** mm:ss → 秒；解析失败返回 0（notify 里就不显示时长） */
function toSec(mmss) {
  const m = /^(\d+):(\d{2})$/.exec(String(mmss || '').trim());
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : 0;
}

let REPORT_STATE = true;   // --qc-only 离线验门禁时关掉，避免写服务器状态
function markState(jobId, patch) {
  if (!REPORT_STATE) return Promise.resolve();
  return api('/api/render-state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ jobId }, patch)),
  }).catch((e) => log(`⚠️ render-state 回报失败 ${jobId}: ${e.message}`));
}

const HERMES = path.join(os.homedir(), '.local', 'bin', 'hermes');
const HERMES_HOME = PROFILE;   // 与台账/锁同一目录

/** 删除合理性审查里的存疑删除数（句中断删 + 切点有停顿 = 可能被误删） */
function suspiciousCount(ws) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ws, '3_审核', '删除合理性审查.json'), 'utf8'));
    return (j.suspicious || []).length;
  } catch (e) { return 0; }
}

/**
 * 交付前体检门禁（2026-11-09）：出片成功后、发任何复检链接之前跑 qc.py。
 *
 * 以前 watcher 出完片直接发链接，QC 是「事后有人想起来才跑」——这条片子补跑时
 * 就有 3 项 FAIL（后经核实都是口径误判）。现在把体检放到门禁位置：
 *   FAIL        → 拦下，页面写明原因，等人修好再重试
 *   WARN / PASS → 放行并留痕
 *   QC 自身跑不起来 → 放行但明确报警，不让体检工具故障把成片卡死
 */
async function qcGate(jobId, ws) {
  if (!QC_GATE) {
    log('⏭ QC 门禁已关闭（KOUBO_QC_GATE=0）');
    return true;
  }
  const py = fs.existsSync(VENV_PY) ? VENV_PY : 'python3';
  let r;
  try {
    r = spawnSync(py, [QC, ws, '--json'], {
      encoding: 'utf8', maxBuffer: 1 << 24, env: SUB_ENV, timeout: 180000,
    });
  } catch (e) {
    r = { error: e, stdout: '', stderr: String(e.message || e) };
  }
  let q = null;
  try { q = JSON.parse(String(r.stdout || '').trim()); } catch (e) { /* 下面按「跑不起来」处理 */ }
  if (!q || !q.overall) {
    const why = [r.error && r.error.message, r.stderr, r.stdout]
      .filter(Boolean).map(String).join(' ').trim().slice(0, 220);
    // 只留本机日志：服务端 /api/render-state 不带 failed 时不落 message，
    // 而这条是「放行」路径，不该把页面标成失败。
    log(`⚠️ QC 未能执行 ${jobId}（${why || '无输出'}）——放行，复检链接照发，请人工复核`);
    return true;
  }
  const c = q.counts || {};
  if (q.overall === 'FAIL') {
    const fails = (q.rows || []).filter((x) => x.level === 'FAIL')
      .map((x) => `${x.no}.${x.name}：${x.detail}`).slice(0, 4).join(' ｜ ');
    log(`⛔ QC 未通过 ${jobId}：${c.FAIL || 0} 项 FAIL → 拦下复检链接。${fails.slice(0, 300)}`);
    // 带 failed 才会被 /api/render-state 写进 render_request.json（服务端只在 failed
    // 分支落 message）。页面按钮会变「重新出片」，修好后可重试；doneAt 已存在，
    // 所以不会自动重跑，也不会重复渲染。
    await markState(jobId, {
      failed: 'qc_gate',
      message: `成片已出，但交付前体检有 ${c.FAIL || 0} 项 FAIL，暂不发复检链接：${fails.slice(0, 260)}`
        + '。修好后点「重新出片」即可重试；详见 3_审核/QC报告.md',
    });
    return false;
  }
  log(`✅ QC 通过 ${jobId}（${c.PASS || 0} 通过 / ${c.WARN || 0} 警告 / 0 失败）`);
  return true;
}

/** 唤醒 Agent 做后审（复用 inbox_server 的 headless 套路：hermes -z "<任务>"） */
function wakeAgent(prompt) {
  if (opt.dryRun) { log(`[dry-run] 本该唤醒 Agent：${prompt.slice(0, 120)}…`); return; }
  if (!fs.existsSync(HERMES)) { log(`⚠️ 找不到 hermes（${HERMES}），无法唤醒后审——请人工接手`); return; }
  try {
    const logf = fs.openSync(path.join(HERMES_HOME, 'watcher_agent.log'), 'a');
    const child = require('child_process').spawn(HERMES, ['-z', prompt], {
      detached: true,
      stdio: ['ignore', logf, logf],
      env: Object.assign({}, process.env, { HERMES_HOME }),
    });
    child.unref();
    log('🤖 已唤醒 Agent 做后审（日志：watcher_agent.log）');
  } catch (e) {
    log(`⚠️ 唤醒 Agent 失败：${e.message}`);
  }
}

/** 出片成功后发「成片复检」链接（抽音频 → 建包 → 上传 → 群通知） */
function sendFinalRound(rec, jobId, out) {
  const ws = rec.localWs;
  const pkg = path.join(ws, '4_发布包');
  // 成片：优先 _4K，其次最大的视频（与发布层一致）
  let video = '';
  try {
    const cands = fs.readdirSync(pkg)
      .filter(f => /\.(mp4|mov|m4v)$/i.test(f) && !/封面/.test(f))
      .map(f => path.join(pkg, f))
      .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    video = cands[0] || '';
  } catch (e) { /* 目录不存在 */ }
  if (!video) { log(`⚠️ 4_发布包 里没有成片，跳发复检链接`); return; }

  // 台账里没有 title 字段（build_review_bundle 只记 videoName），直接拿 videoName 会发出
  // 「1000025404 第 1 版出好了」这种名字。这里按优先级取：台账 → 飞书选题标题 → 视频名。
  let title = rec.title || '';
  if (!title) {
    try {
      const fs2 = JSON.parse(fs.readFileSync(path.join(ws, '1_转录', 'feishu_script.json'), 'utf8'));
      title = String(fs2.title || '').trim();
    } catch (e) { /* ASR-only 没有 feishu_script.json */ }
  }
  if (!title) title = rec.videoName || '';
  const args = [FINAL_BUNDLE, '--ws', ws, '--video', video, '--title', title, '--upload', '--register'];
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 1 << 26 });
  const txt = `${r.stdout || ''}\n${r.stderr || ''}`;
  if (r.status !== 0) {
    log(`⚠️ 复检包构建/上传失败（不影响成片）: ${txt.trim().split('\n').slice(-2).join(' ').slice(0, 240)}`);
    return;
  }
  const url = (/🔗\s*(https:\/\/\S+)/.exec(txt) || [])[1];
  const round = (/第\s*(\d+)\s*版/.exec(txt) || [])[1] || '1';
  const sha = (/finalSha\s+(\w+)/.exec(txt) || [])[1] || '';
  if (!url) { log(`⚠️ 复检包没打印链接，跳过群通知`); return; }

  const n = [NOTIFY, '--final', '--url', url, '--title', title, '--round', String(round)];
  const mm = /成片\s+(\d+:\d{2})/.exec(out);            // apply_review 的输出里有成片时长
  if (mm) n.push('--duration', String(toSec(mm[1])));
  const nr = spawnSync(process.execPath, n, { encoding: 'utf8' });
  if (nr.status !== 0) log(`⚠️ 复检群通知失败: ${(nr.stderr || '').slice(0, 200)}`);
  log(`🎧 复检链接已发群：${url}`);
}

async function processOne(item) {
  const jobId = item.jobId;
  const rec = readLedger().find((r) => r.jobId === jobId);
  if (!rec) return markState(jobId, { failed: 'no-ledger', message: '本机台账里没有这条，定位不到工作区' });
  if (!rec.localWs || !fs.existsSync(rec.localWs)) {
    return markState(jobId, { failed: 'no-workspace', message: `工作区不存在：${rec.localWs || '(空)'}` });
  }
  const video = resolveVideo(rec);
  if (!video) return markState(jobId, { failed: 'no-video', message: `找不到源视频（${rec.videoName}）` });

  log(`▶ 接手 ${jobId}（${rec.videoName}）rev=${item.rev || 0}`);
  await markState(jobId, { startedAt: new Date().toISOString() });

  const args = [APPLY, '--job', jobId, '--ws', rec.localWs, '--video', video];
  if (opt.dryRun) args.push('--dry-run');
  const t0 = Date.now();
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  const out = `${r.stdout || ''}\n${r.stderr || ''}`;
  // 全量输出落盘（2026-11-04）：失败时日志里只有一行摘要，export 为什么挂只能靠重跑反推。
  // 有了这份文件，回灌失败/交叉校验偏差/一致性告警都能直接翻现场。
  try {
    fs.writeFileSync(path.join(PROFILE, `apply_${jobId}.log`),
      `# ${new Date().toISOString()} exit=${r.status}\n${out}\n`);
  } catch (e) { /* 日志写不了不影响主流程 */ }

  if (r.status === 0) {
    const mm = /成片\s+(\d+:\d{2})/.exec(out);
    const keeps = /保留\s+(\d+)\s*段/.exec(out);
    log(`✅ 出片完成 ${jobId}（${secs}s）成片 ${mm ? mm[1] : '?'} / 保留 ${keeps ? keeps[1] : '?'} 段`);
    await markState(jobId, { doneAt: new Date().toISOString() });

    // 门禁：体检不过就不发任何链接（脚本直发 / --done / Agent 后审三条路都在这里收口）
    if (!(await qcGate(jobId, rec.localWs))) return;

    // ── 两段式（2026-11-02）─────────────────────────────────
    // 干净：脚本直发复检链接（快、省 token）
    // 有存疑删除：唤醒 Agent 先做后审修正（准），由它修完再发链接
    //   —— 页面点「改好了」这条路上 Agent 原本不在环，suspicious 没人看，
    //      等于把质量交给脚本；这里是补上那一环。
    const sus = suspiciousCount(rec.localWs);
    if (sus > 0) {
      log(`🤔 ${jobId} 有 ${sus} 处存疑删除 → 交 Agent 后审，暂不发复检链接`);
      await markState(jobId, {
        doneAt: new Date().toISOString(),
        message: `已出片，${sus} 处存疑删除待 Agent 听审`,
      });
      if (!opt.dryRun) {
        wakeAgent(
          `watcher 已按手机端定稿出片（job ${jobId}，工作区 ${rec.localWs}），` +
          `但 3_审核/删除合理性审查.json 里有 ${sus} 处 suspicious（句中断删+切点有停顿，` +
          '可能是用户误删了真重说）。请做后审：逐条听审，' +
          '删错的改 finalSelected 后 apply_review --force 重跑；确认无误或修正完，' +
          '先用 .venv/bin/python pipeline/qc.py <工作区> --json 跑交付前体检，' +
          '有 FAIL 先修掉，PASS/WARN 之后再跑 build_final_bundle 发成片复检链接到群里。'
        );
      }
      return;
    }
    if (!opt.dryRun) {
      // 路径 B：发成片复检链接（可返工）。路径 A（剪映）由人自己看，用 --done 那套。
      const render = (readLedger().find(x => x.jobId === jobId) || {}).render;
      if (render === 'jianying') {
        const n = [NOTIFY, '--done', '--job', jobId, '--title', rec.title || rec.videoName || ''];
        if (mm) n.push('--duration', String(toSec(mm[1])));
        if (keeps) n.push('--keeps', keeps[1]);
        const nr = spawnSync(process.execPath, n, { encoding: 'utf8' });
        if (nr.status !== 0) log(`⚠️ 群通知失败（不影响出片）: ${(nr.stderr || '').slice(0, 200)}`);
      } else {
        sendFinalRound(rec, jobId, out);
      }
    }
  } else if (r.status === 2) {
    const why = (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' ').slice(0, 300);
    log(`⏸ 前置校验不通过 ${jobId}: ${why}`);
    await markState(jobId, { failed: 'gate', message: why || '前置校验不通过（没改？已经出过片？）' });
  } else {
    const why = (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' ').slice(0, 300);
    log(`❌ 出片失败 ${jobId}（${secs}s，exit ${r.status}）: ${why}`);
    await markState(jobId, { failed: 'error', message: why || `apply_review 退出码 ${r.status}` });
  }
}

// ── 发布：领活 / 预检 / 交棒给 Agent ──────────────────────

/** 回报发布状态（stage: preflight|publish；doneAt / failed） */
function markPub(jobId, patch) {
  if (!REPORT_STATE) return Promise.resolve();
  return api('/api/publish-state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ jobId }, patch)),
  }).catch((e) => log(`⚠️ publish-state 回报失败 ${jobId}: ${e.message}`));
}

/** 4_发布包 里的成片：优先 *_4K.mp4，其次目录里最大的视频（与发布层一致） */
function resolveFinalVideo(ws) {
  const pkg = path.join(ws, '4_发布包');
  try {
    const cands = fs.readdirSync(pkg)
      .filter((f) => /\.(mp4|mov|m4v)$/i.test(f) && !/封面/.test(f))
      .map((f) => path.join(pkg, f))
      .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    const k4 = cands.filter((p) => /_4K\.mp4$/i.test(p));
    return k4[0] || cands[0] || '';
  } catch (e) { return ''; }
}

/** 预检：exit 0 放行（可能带 ⚠️）/ 1 有 ❌ 必须修 / 2 用法错误 */
function runPreflight(ws, video) {
  let r;
  try {
    r = spawnSync('/bin/bash', [PREFLIGHT, ws, '--video', video], {
      encoding: 'utf8', maxBuffer: 1 << 22, env: SUB_ENV, timeout: 180000,
    });
  } catch (e) {
    r = { error: e, status: -1, stdout: '', stderr: String(e.message || e) };
  }
  const out = `${r.stdout || ''}\n${r.stderr || ''}`;
  return { ok: r.status === 0, status: r.status, out };
}

/** 发布交棒：预检过了才叫 Agent，Agent 跑完必须用 curl 回报 publish-state */
function publishPrompt({ jobId, ws, video, account }) {
  const token = path.join(PROFILE, 'koubo_admin_token');
  const payload = JSON.stringify({ jobId });
  const accountFlag = account ? ` --account "${account}"` : '';
  const accountLine = account ? `目标账号：${account}（accounts.json 里的账号名；该账号没配的平台会跳过）。` : '目标账号未指定：按单账号默认流程发布；若这条片子该发小号，先跟用户确认账号再跑。';
  return [
    `用户在手机成片复检页点了「发布」（job ${jobId}，工作区 ${ws}）。`,
    `预检已经跑过并通过（preflight.sh exit 0，预检只做检查、不改文件）；成片：${video}`,
    '',
    accountLine,
    '请执行三平台发布：',
    `1) 先写 4_发布包/平台标题.json（小红书 ≤20 字、视频号 ≤16 字，读飞书选题标题+正文自己写，`,
    '   不要硬切；两个平台要有区分度，视频号短标题不带标点）；',
    `2) bash "${PUBLISH_ALL}" "${ws}" --video "${video}"${accountFlag}`,
    '3) 成功判据必须是平台侧可观测状态：抖音预填留待接管 / 小红书草稿箱计数 +1 / 视频号「已保存」。',
    '   不许把「没报错」当成功，也不许把「草稿箱」三个字当成功文案。',
    '4) 不管成功失败，结束前都必须回报页面状态（不回报页面会一直显示「正在发布」）：',
    `   curl -sS -X POST "${BASE}/api/publish-state?k=$(cat ${token})" \\`,
    '     -H "Content-Type: application/json" \\',
    `     -d '{"jobId":"${jobId}","doneAt":true,"message":"抖音：…；小红书：…；视频号：…"}'`,
    `   失败就把 "doneAt":true 换成 "failed":"publish","message":"<卡在哪一步、缺什么>"。`,
    '5) 然后在群里汇报各平台状态和需要人接手的地方（抖音要她自己点暂存/发布，视频号小红书在草稿箱）。',
    '',
    '注意：这条是页面按钮触发的，不要再问「要不要发」，也不要重跑剪辑或渲染。',
    // 2026-11-10：截图核对是今天拖 30 分钟的主因（vision 逐张 30~120s，还撞超时后重试）。
    // 成功判据以 run_publish_all.sh 的机器可读输出 + 平台页面文本为准，截图只落盘存档不逐张看。
    '别用 vision_analyze 逐张核对平台截图（单张 30~120s，超时会重试，直接把回报拖到超时）。',
    '判定成功用脚本输出里的可观测状态（抖音预填完成 / 小红书草稿箱计数 / 视频号「已保存」），',
    '截图只作为证据落盘，最多抽 1 张确认页面没白屏。',
  ].join('\n');
}

/** 领一条发布请求：预检 → 交棒 Agent */
async function processPublish(item) {
  const jobId = item.jobId;
  const rec = readLedger().find((r) => r.jobId === jobId);
  if (!rec || !rec.localWs || !fs.existsSync(rec.localWs)) {
    return markPub(jobId, { failed: 'no-workspace', message: '本机台账里找不到这条的工作区，发不了' });
  }
  const video = resolveFinalVideo(rec.localWs);
  if (!video) {
    return markPub(jobId, { failed: 'no-video', message: '4_发布包 里没有成片，先出片再发' });
  }
  const account = rec.account || item.account || item.publishAccount || '';
  log(`▶ 接手发布 ${jobId}（${path.basename(video)}）`);
  await markPub(jobId, { startedAt: new Date().toISOString(), stage: 'preflight' });

  const pf = runPreflight(rec.localWs, video);
  const fails = pf.out.split('\n').filter((l) => l.includes('❌')).map((l) => l.replace(/^\s*❌\s*/, '').trim());
  if (!pf.ok) {
    const why = fails.length ? fails.slice(0, 4).join(' ｜ ') : pf.out.trim().split('\n').slice(-2).join(' ');
    log(`⛔ 发布预检未通过 ${jobId}（exit ${pf.status}）：${why.slice(0, 300)}`);
    return markPub(jobId, {
      failed: 'preflight',
      message: `发布前预检没通过，先修这些：${why.slice(0, 500)}。修好后点「发布」重试；明细见 preflight 输出。`,
    });
  }
  log(`✅ 发布预检通过 ${jobId}，交棒 Agent 跑三平台`);
  await markPub(jobId, { stage: 'publish', message: '预检通过，正在上传到三平台' });

  if (opt.dryRun) { log(`[dry-run] 本该唤醒 Agent 发布：${path.basename(video)}`); return; }
  if (process.env.KOUBO_PUBLISH_FAKE === '1') {
    log(`[KOUBO_PUBLISH_FAKE] 演练模式，不真发`);
    return markPub(jobId, { doneAt: true, message: '（演练）预检通过，未真的发布' });
  }
  wakeAgent(publishPrompt({ jobId, ws: rec.localWs, video, account }));
}

/** 发布轮询：领新活 + 超时看门狗（Agent 卡住时别让页面一直「正在发布」） */
async function tickPublish() {
  let data;
  try { data = await api('/api/publish-pending'); }
  catch (e) { if (opt.verbose) log(`⚠️ 查询发布待办失败: ${e.message}`); return; }

  for (const it of (data && data.inflight) || []) {
    const age = Date.now() - new Date(it.startedAt).getTime();
    if (age > PUBLISH_TIMEOUT_MS) {
      const min = Math.round(age / 60000);
      log(`⏰ 发布超时 ${it.jobId}（已 ${min} 分钟没回音，stage=${it.stage || '?'}）`);
      await markPub(it.jobId, {
        failed: 'timeout',
        message: `发布已经 ${min} 分钟没回音，可能卡在浏览器登录态或上传。回群里说一声，或人工看一眼。`,
      });
    }
  }

  const list = (data && data.pending) || [];
  if (!list.length) return;
  // 一次只领一条：发布要占一整个浏览器窗口，两条并发会互相踩登录态/上传槽位。
  // 前面那条没结束（inflight）时也先等——它们照样是串行。
  log(`📤 待发布 ${list.length} 条`);
  await processPublish(list[0]);
}

async function tick() {
  let data;
  try { data = await api('/api/pending'); }
  catch (e) { log(`⚠️ 查询待办失败: ${e.message}`); data = null; }
  const list = (data && data.pending) || [];
  if (!list.length) { if (opt.verbose) log('· 无待办'); }
  else {
    log(`📥 待出片 ${list.length} 条`);
    for (const item of list) await processOne(item);   // 串行：渲染很重，不并行
  }
  // 出片之后再处理发布（同一条片子通常先出片、用户听完再点发布）
  await tickPublish();
}

// ── 单实例锁 ──────────────────────────────────────────────
function takeLock() {
  try {
    const j = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
    if (j.pid && j.pid !== process.pid) {
      try { process.kill(j.pid, 0); console.error(`已有 watcher 在跑（PID ${j.pid}），退出`); return false; }
      catch (e) { /* 陈旧锁，接管 */ }
    }
  } catch (e) { /* 无锁或坏锁 */ }
  fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  return true;
}
function releaseLock() {
  try {
    const j = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
    if (j.pid === process.pid) fs.unlinkSync(LOCK);
  } catch (e) { /* ignore */ }
}

(async () => {
  if (opt.qcOnly !== null) {
    REPORT_STATE = false;
    LOG_TO_FILE = false;
    const ok = await qcGate('qc-probe', opt.qcOnly);
    console.log(ok ? '✅ QC_GATE_PASS（放行）' : '⛔ QC_GATE_BLOCK（拦下）');
    process.exit(ok ? 0 : 3);
  }
  if (!fs.existsSync(TOKEN_FILE)) { console.error(`缺 admin token: ${TOKEN_FILE}`); process.exit(1); }
  if (!fs.existsSync(APPLY)) { console.error(`缺 apply_review.js: ${APPLY}`); process.exit(1); }
  if (!takeLock()) process.exit(1);
  log(`👀 watcher 启动 pid=${process.pid} interval=${opt.interval}s${opt.dryRun ? ' [dry-run]' : ''}`);

  process.on('SIGTERM', () => { releaseLock(); process.exit(0); });
  process.on('SIGINT', () => { releaseLock(); process.exit(0); });

  if (opt.once) { await tick(); await new Promise((r) => setTimeout(r, 200)); releaseLock(); process.exit(0); }
  for (;;) {
    await tick();
    await new Promise((r) => setTimeout(r, opt.interval * 1000));
  }
})();
