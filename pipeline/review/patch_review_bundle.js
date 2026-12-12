#!/usr/bin/env node
/**
 * patch_review_bundle.js —— 给【已经发出去的审核链接】原地补上字幕分行（2026-11-11）
 *
 * 场景：分行前置改造上线前打包的审核包，cues 只有 {start,end,text}，没有 wordIdxs，
 * 新审核页会隐藏分行区。重新打包会换 jobId / 换链接 / 要重发群消息，没必要；
 * 本脚本只补字段，不改 jobId、不换 token、不动用户已经做过的修改（review_state 全字段保留）。
 *
 * 前提：服务器 loadJob() 每次请求都重读 bundle.json（无缓存），所以补完刷新原链接即生效。
 * 部署新页面仍要走 deploy/ship.sh，本脚本只负责数据。
 *
 * 用法：
 *   node patch_review_bundle.js --job <jobId> [--ws <剪口播工作区>] \
 *        [--server koubo-server] [--dry-run]
 *
 * 默认从 ~/.koubo/review_jobs.json 按 jobId 找本地工作区。
 * 会把工作区的 subtitles_final.json 按 KOUBO_SUB_BASIS=review 重导一次（几秒，不重跑转录），
 * 只把「字幕相关」字段 patch 进服务器 bundle.json，review_state.json 只补 lineBreaks。
 * 远端两个文件都会先备份成 .bak-<时间戳>。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SKILL_DIR = path.resolve(__dirname, '..', '..');
const EXPORT_SUBS = path.join(SKILL_DIR, 'transcribe', 'scripts', 'export_final_subtitles.js');
const LEDGER = path.join(os.homedir(), '.koubo', 'review_jobs.json');
const REMOTE_JOBS = '/opt/koubo-review/data/jobs';
const JOB_ID_RE = /^[a-z0-9][a-z0-9_-]{7,63}$/;

function parseArgs(argv) {
  const o = { job: null, ws: null, server: 'koubo-server', dryRun: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { const v = argv[++i]; if (v == null) die(`参数 ${a} 缺少值`); return v; };
    switch (a) {
      case '--job': o.job = next(); break;
      case '--ws': o.ws = path.resolve(next()); break;
      case '--server': o.server = next(); break;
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
  const out = ssh(server, `cat ${JSON.stringify(file)}`);
  try { return JSON.parse(out); } catch (e) { die(`远端 ${file} 不是合法 JSON：${e.message}`); }
}
function remoteWrite(server, file, obj, dryRun) {
  const body = JSON.stringify(obj, null, 2) + '\n';
  if (dryRun) { log(`   [dry-run] 将写 ${file}（${body.length} 字节）`); return; }
  const tmp = `${file}.patchtmp`;
  ssh(server, `cat > ${JSON.stringify(tmp)} && mv -f ${JSON.stringify(tmp)} ${JSON.stringify(file)}`, body);
}

function main() {
  const o = parseArgs(process.argv);
  const jobId = o.job;

  // 1) 找本地工作区
  let ws = o.ws;
  if (!ws) {
    const ledger = readJSON(LEDGER, []) || [];
    const rec = (Array.isArray(ledger) ? ledger : []).find(x => x && x.jobId === jobId);
    if (rec && rec.localWs) ws = rec.localWs;
  }
  if (!ws || !fs.existsSync(path.join(ws, '1_转录', 'subtitles_words.json'))) {
    die(`找不到工作区：${ws || '(ledger 里没有)'}。用 --ws 指定 <输出根>/.../剪口播`);
  }
  log(`📦 原地补包：${jobId}`);
  log(`   工作区：${ws}`);

  // 2) 按定版文本基准重导字幕（不重跑转录 / 飞书匹配 / 语义决策）
  const subsPath = path.join(ws, '3_审核', 'subtitles_final.json');
  let subs = fs.existsSync(subsPath) ? readJSON(subsPath, null) : null;
  const needExport = !subs || subs.subBasis !== 'review' || !Array.isArray(subs.cues)
    || !subs.cues.length || !subs.cues.every(c => Array.isArray(c.wordIdxs));
  if (needExport) {
    // 上一轮出片留下的页面定版断点不能串到这一轮，移开留档
    const pageBreaks = path.join(ws, '3_审核', '页面断句定版.json');
    if (fs.existsSync(pageBreaks)) {
      const bak = pageBreaks.replace(/\.json$/, `.prepatch-${Date.now()}.json`);
      try { fs.renameSync(pageBreaks, bak); log(`🧹 旧页面定版断点已留档：${path.basename(bak)}`); } catch (e) { warn(`移走旧断点失败：${e.message}`); }
    }
    if (o.dryRun) log('   [dry-run] 将按 KOUBO_SUB_BASIS=review 重导一次字幕');
    else {
      log('📄 按「审核页定版文本」基准重导字幕分行…');
      try {
        execFileSync(process.execPath, [EXPORT_SUBS, ws], {
          encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 28,
          env: Object.assign({}, process.env, { KOUBO_SUB_BASIS: 'review' }),
        });
      } catch (e) {
        die(`export_final_subtitles.js 失败：${String(e.stderr || e.message).split('\n').slice(-4).join(' ')}`);
      }
      subs = readJSON(subsPath, null);
    }
  } else {
    log(`📄 复用已按定版基准导出的字幕（${subs.cues.length} 行）`);
  }
  if (o.dryRun) { log('\n(--dry-run：以上为计划，未改任何远端文件)'); return; }
  if (!subs || !Array.isArray(subs.cues) || !subs.cues.every(c => Array.isArray(c.wordIdxs))) {
    die('重导后 cues 仍缺 wordIdxs，停止补包（不要下发一份会让页面瞎猜换行的数据）');
  }

  const cues = subs.cues;
  const lineBreaks = cues.map(c => c.wordIdxs.slice()).filter(a => a.length);
  const maxLineLen = cues.reduce((m, c) => Math.max(m, [...String(c.text || '')].length), 0);
  const subtitleInfo = {
    lineCount: cues.length,
    lineBreakSource: subs.lineBreakSource || null,
    maxLineLen,
    maxLen: 16,
    basis: subs.subBasis || 'review',
  };
  log(`   ${cues.length} 行 / 断点 ${lineBreaks.length} 组 / 最长 ${maxLineLen} 字 / 断点源 ${subtitleInfo.lineBreakSource}`);

  // 3) 拉远端现状
  const rBundle = `${REMOTE_JOBS}/${jobId}/bundle.json`;
  const rState = `${REMOTE_JOBS}/${jobId}/review_state.json`;
  const bundle = remoteRead(o.server, rBundle);
  let state = null;
  try { state = remoteRead(o.server, rState); } catch (e) { die(`读不到远端 review_state.json：${e.message}`); }
  if (!bundle || !bundle.jobId || bundle.jobId !== jobId) die('远端 bundle.json 的 jobId 对不上，停止');
  log(`   远端 state：rev=${state.rev || 0} done=${!!state.done} 已删除 ${(state.finalSelected || []).length} 词 / 改字 ${Object.keys(state.corrections || {}).length} 处`);

  // 4) 备份（原子写 + 可回滚）
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  ssh(o.server, `cp -a ${JSON.stringify(rBundle)} ${JSON.stringify(rBundle + '.bak-' + ts)} && `
    + `cp -a ${JSON.stringify(rState)} ${JSON.stringify(rState + '.bak-' + ts)}`);
  log(`💾 已备份远端 bundle.json / review_state.json（.bak-${ts}）`);

  // 5) patch bundle：只动字幕相关字段，keeps / 删除集 / 封面 / BGM 一律不碰
  bundle.initial = bundle.initial || {};
  bundle.initial.subtitleCues = cues;
  bundle.initial.subtitleLineBreaks = lineBreaks;
  bundle.initial.subtitleInfo = subtitleInfo;
  remoteWrite(o.server, rBundle, bundle, false);

  // 6) patch state：全字段保留；已有 lineBreaks（用户改过）就不覆盖
  const hadBreaks = Array.isArray(state.lineBreaks) && state.lineBreaks.length;
  if (!hadBreaks) state.lineBreaks = lineBreaks;
  remoteWrite(o.server, rState, state, false);
  log(hadBreaks
    ? '🖐️ state 已有页面定版分行（用户改过），保留她的版本不动'
    : `📝 state 已补 lineBreaks（${lineBreaks.length} 行），rev 保持 ${state.rev || 0} 不变`);

  const url = `http://127.0.0.1:8793/r/${jobId}/?k=${bundle.jobToken}`;
  log(`\n✅ 补包完成：${url}`);
  log('   链接与 token 都没变，刷新原链接即可看到「成片字幕 · 分行」区（需先部署新页面）');
}

main();
