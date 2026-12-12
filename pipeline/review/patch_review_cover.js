#!/usr/bin/env node
/**
 * patch_review_cover.js —— 给【已经发出去的审核链接】原地补封面图（2026-11-12）
 *
 * 场景：打包时没找到源视频（收件站原文件已被剪切到 素材/），buildCover 返回 null，
 * bundle.frames.cover=null → 审核页左上角没图，连「改封面标题」的入口也一起没了。
 *
 * 为什么不能简单重跑 build_review_bundle.js --upload：
 *   ① 会生成新 jobId / 新 token / 新链接，用户手里的链接作废、群消息要重发；
 *   ② uploadBundle 用 rsync --delete 覆盖整个 job 目录，会把 review_state.json
 *      里她已经做过的删改、断行、封面文案全抹掉。
 * 所以这里只做三件事：本地重做一张封面 → 单文件上传到该 job 的 frames/ →
 * patch 远端 bundle.json 的 frames 字段。review_state.json 一律不碰，bundle
 * 修改前先备份成 .bak-<时间戳>。
 *
 * 服务器 /api/bundle 每次都重读 bundle.json，coverVersion 取 cover.jpg 的 mtime，
 * 所以补完刷新原链接即可看到图，不用重启服务、不用换 token。
 *
 * 用法：
 *   node patch_review_cover.js --job <jobId> [--ws <剪口播工作区>] \
 *        [--server koubo-server] [--refresh-titles] [--dry-run]
 *
 * --refresh-titles（2026-11-12）：按 cover_titles.py 的唯一裁决重算封面候选
 * （飞书「封面文案」主推 + 「候选标题」备选），同步 bundle 的 coverCandidates /
 * coverCandidatesSource / coverTitle，并把主推写进本地 2_分析/封面.json 的 title
 * ——否则用户没改过标题时 apply_review 出片会按旧标题重做封面。
 * 用户在页面改过的（review_state.coverTitle 非空）一律以她的为准。
 *
 * 默认从 ~/.koubo/review_jobs.json 按 jobId 找本地工作区。
 * 封面生成逻辑直接复用 build_review_bundle.js 的 buildCover / resolveSourceVideo，
 * 避免两份实现漂移（现成封面 → 现场生成带标题封面 → ffmpeg 抽帧兜底）。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { resolveSourceVideo, buildCover } = require('./build_review_bundle.js');
const SKILL_DIR = path.resolve(__dirname, '..', '..');
const PY = fs.existsSync(path.join(SKILL_DIR, '.venv', 'bin', 'python'))
  ? path.join(SKILL_DIR, '.venv', 'bin', 'python') : 'python3';
const COVER_TITLES = path.join(SKILL_DIR, 'pipeline', 'render', 'cover_titles.py');

const LEDGER = path.join(os.homedir(), '.koubo', 'review_jobs.json');
const REMOTE_JOBS = '/opt/koubo-review/data/jobs';
const JOB_ID_RE = /^[a-z0-9][a-z0-9_-]{7,63}$/;

function parseArgs(argv) {
  const o = { job: null, ws: null, server: 'koubo-server', dryRun: false, refreshTitles: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { const v = argv[++i]; if (v == null) die(`参数 ${a} 缺少值`); return v; };
    switch (a) {
      case '--job': o.job = next(); break;
      case '--ws': o.ws = path.resolve(next()); break;
      case '--server': o.server = next(); break;
      case '--refresh-titles': o.refreshTitles = true; break;
      case '--dry-run': o.dryRun = true; break;
      case '-h': case '--help': console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0);
      default: die(`未知参数: ${a}`);
    }
  }
  if (!o.job) die('需要 --job <jobId>');
  if (!JOB_ID_RE.test(o.job)) die(`jobId 不合规：${o.job}`);
  return o;
}
function die(msg) { console.error(`❌ ${msg}`); process.exit(1); }
function warn(msg) { console.error(`⚠️  ${msg}`); }
function log(msg) { console.log(msg); }
const readJSON = (p, fb) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fb; } };

function ssh(server, cmd, input) {
  return execFileSync('ssh', [server, cmd], {
    encoding: 'utf8', maxBuffer: 1 << 28,
    ...(input != null ? { input: String(input) } : {}),
  });
}
function remoteRead(server, file) {
  try { return JSON.parse(ssh(server, `cat ${JSON.stringify(file)}`)); }
  catch (e) { die(`读不到远端 ${file}：${e.message}`); }
}
// 用户还没动过审核页时，服务器可能根本没写 review_state.json —— 那是正常的，不是错误
function remoteReadOptional(server, file) {
  try { return JSON.parse(ssh(server, `cat ${JSON.stringify(file)}`)); }
  catch (e) { return null; }
}

function main() {
  const o = parseArgs(process.argv);
  const jobId = o.job;
  const rDir = `${REMOTE_JOBS}/${jobId}`;
  const rBundle = `${rDir}/bundle.json`;
  const rCover = `${rDir}/frames/cover.jpg`;

  // 1) 本地工作区
  let ws = o.ws;
  if (!ws) {
    const ledger = readJSON(LEDGER, []) || [];
    const rec = (Array.isArray(ledger) ? ledger : []).find(x => x && x.jobId === jobId);
    if (rec && rec.localWs) ws = rec.localWs;
  }
  if (!ws || !fs.existsSync(path.join(ws, '1_转录', 'subtitles_words.json'))) {
    die(`找不到工作区：${ws || '(ledger 里没有)'}。用 --ws 指定 <输出根>/.../剪口播`);
  }
  const bundleDir = path.join(ws, '3_审核', 'bundle', jobId);
  const localCover = path.join(bundleDir, 'frames', 'cover.jpg');
  log(`📦 原地补封面：${jobId}`);
  log(`   工作区：${ws}`);

  // 2) 远端现状：确认 job 存在，读她可能已经改过的封面文案
  const bundle = remoteRead(o.server, rBundle);
  if (!bundle || bundle.jobId !== jobId) die('远端 bundle.json 的 jobId 对不上，停止');
  const state = remoteReadOptional(o.server, `${rDir}/review_state.json`);
  const stateCover = String((state && state.coverTitle) || '').trim();
  let titleRefresh = null;
  if (o.refreshTitles) {
    const r = spawnSync(PY, [COVER_TITLES, ws, '--json-detail'], { encoding: 'utf8' });
    let j = null;
    try { j = JSON.parse(String(r.stdout || '{}')); } catch (e) { /* 下面统一报错 */ }
    if (!j || !Array.isArray(j.candidates) || !j.candidates.length) {
      die(`cover_titles.py 没返回候选：${String(r.stderr || r.stdout || '').slice(-200)}`);
    }
    titleRefresh = {
      candidates: j.candidates.map(x => String(x).trim()).filter(Boolean).slice(0, 3),
      source: String(j.source || 'script'),
      primary: String(j.primary || '').trim(),
    };
    log(`   新候选（${titleRefresh.source}）：${titleRefresh.candidates.join(' / ')}`);
    log(`   主推：${titleRefresh.primary}${stateCover ? '（用户已改过封面文案，仍以她的为准）' : ''}`);
  }
  const coverTitle = stateCover || (titleRefresh && titleRefresh.primary)
    || bundle.coverTitle || readJSON(path.join(ws, '2_分析', '封面.json'), {}).title || '';
  log(`   封面文案：${coverTitle || '(空，交给 build_cover.py 兜底)'}`);
  log(`   远端 frames：${JSON.stringify(bundle.frames || {})}`);

  // 出片端 apply_review 只在用户改过标题时才写 封面.json.title；
  // 她没改过时沿用文件里的旧值。这里同步主推，否则这次审核页换了标题、
  // 等「改好了」回灌出片时封面又变回接片模型编的那句。
  const covPath = path.join(ws, '2_分析', '封面.json');
  const covLocal = readJSON(covPath, {}) || {};
  const needLocalSync = !!titleRefresh && !stateCover && !!coverTitle && covLocal.title !== coverTitle;
  if (needLocalSync) log(`   将同步本地 封面.json.title：${JSON.stringify(covLocal.title)} → ${JSON.stringify(coverTitle)}`);

  // 3) 定位源视频 + 生成封面（与打包同一套逻辑）
  const videoName = path.basename(path.dirname(ws)).replace(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}_/, '');
  const video = resolveSourceVideo(ws, videoName);
  if (!video) die(`找不到源视频（找过 <工作区>/素材/ 与 ~/Movies/原片/）：${videoName}`);
  log(`   源视频：${video}`);
  if (o.dryRun) { log('\n(--dry-run：以上为计划，未生成/上传任何文件)'); return; }

  if (needLocalSync) {
    const next = Object.assign({}, covLocal, { title: coverTitle });
    if (covLocal.title && !covLocal._prevTitle) next._prevTitle = covLocal.title;
    next.editedBy = 'feishu-cover-title';
    fs.writeFileSync(covPath, JSON.stringify(next, null, 2) + '\n');
    log(`📝 本地 封面.json.title 已同步为「${coverTitle}」（旧值留 _prevTitle）`);
  }

  fs.mkdirSync(path.dirname(localCover), { recursive: true });
  const made = buildCover({ ws, outDir: bundleDir, title: coverTitle, video,
    regenerate: !!needLocalSync });   // 标题换了就别复用叠着旧字的 draft_cover.jpg
  if (!made.file || !fs.existsSync(localCover)) die('封面生成失败（没有产出 frames/cover.jpg）');
  log(`   本地封面：${localCover}（${(fs.statSync(localCover).size / 1024).toFixed(0)} KB，来源 ${made.source}）`);

  // 4) 只传这一张图，先写临时名再 mv（不碰同目录其它文件，更不碰 review_state.json）
  const tmpCover = `${rDir}/frames/.cover.jpg.new`;
  ssh(o.server, `mkdir -p ${JSON.stringify(rDir + '/frames')}`);
  execFileSync('scp', ['-q', localCover, `${o.server}:${tmpCover}`], { stdio: 'inherit' });
  ssh(o.server, `mv -f ${JSON.stringify(tmpCover)} ${JSON.stringify(rCover)} && chmod 644 ${JSON.stringify(rCover)}`);
  log('🖼  封面图已上传到原 job 的 frames/');

  // 5) patch bundle.json（原子写 + 备份），只动 frames / coverTitle
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  ssh(o.server, `cp -a ${JSON.stringify(rBundle)} ${JSON.stringify(rBundle + '.bak-' + ts)}`);
  bundle.frames = Object.assign({}, bundle.frames || {}, {
    cover: 'cover.jpg', coverSource: 'patched', items: (bundle.frames && bundle.frames.items) || [],
  });
  if (titleRefresh) {
    bundle.coverCandidates = titleRefresh.candidates;
    bundle.coverCandidatesSource = titleRefresh.source;
    log(`🏷  封面候选已换成 ${titleRefresh.source} 来源的 ${titleRefresh.candidates.length} 条`);
  }
  if (coverTitle) bundle.coverTitle = coverTitle;
  const tmpBundle = `${rBundle}.patchtmp`;
  ssh(o.server, `cat > ${JSON.stringify(tmpBundle)} && mv -f ${JSON.stringify(tmpBundle)} ${JSON.stringify(rBundle)}`,
    JSON.stringify(bundle, null, 2) + '\n');
  log(`💾 bundle.json 已 patch（备份 .bak-${ts}），review_state.json 未改动`);

  log(`\n✅ 补封面完成：http://127.0.0.1:8793/r/${jobId}/?k=${bundle.jobToken}`);
  log('   链接与 token 都没变，刷新原链接即可看到左上角封面图；点图可改封面标题');
}

main();
