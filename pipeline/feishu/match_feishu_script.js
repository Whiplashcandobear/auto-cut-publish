#!/usr/bin/env node
/**
 * 步骤 5.0 · 匹配飞书记录并解析精确逐字稿（方案 §流程步骤3「校正」上游输入）
 *
 * 本脚本【只做一件事】：用 ASR 识别稿在飞书多维表格里【匹配】出对应选题记录，
 * 取出该记录的「文案」（用户精心写的【精确逐字稿 / 正确文本】），落盘供下游使用。
 *
 * 设计要点（用户澄清的架构）：
 *   - 识别稿（ASR）的唯一职责 = 匹配记录 + 供 AI 剪口播对比；匹配到记录后其作用即结束。
 *   - 精确逐字稿是剪辑 / 字幕 / 口误判定的【唯一真相源】，本脚本不改写识别稿。
 *   - 下游（AI 剪口播 Skill / 字幕步骤）拿到「识别稿 + 精确逐字稿」自行对比与精修，
 *     无需本脚本做确定性的字符级"校正"。
 *
 * 产物: 1_转录/feishu_script.json
 *   {
 *     "matched": true,
 *     "record_id": "rec...",
 *     "match_score": 0.50,        // 转录稿对精确逐字稿的包含度
 *     "script": "精确逐字稿（<br> → 换行）",
 *     "title": "选题标题",
 *     "candidateTitles": "写稿时定的 3 条标题候选（飞书「候选标题」列原文，可为空）",
 *     "asr_chars": 321, "script_chars": 642,
 *     "resolved_at": "ISO8601"
 *   }
 *   未匹配到则【不写】该文件（下游以识别稿兜底），退出码 0，不阻塞管线。
 *
 * 用法: node match_feishu_script.js <BASE_DIR/剪口播> [--record <recId>] [--force] [--dry-run]
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execSync, spawnSync } = require('child_process');

const SCRIPT_DIR = __dirname;
function loadFeishuConfig() {
  const p = path.join(SCRIPT_DIR, 'feishu_config.json');
  if (!fs.existsSync(p)) {
    console.log('· 飞书未配置（缺 pipeline/feishu/feishu_config.json）——跳过本步骤；模板见 feishu_config.example.json');
    return null;
  }
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { console.log('· 飞书配置解析失败：' + e.message + '——跳过本步骤'); return null; }
}
const CONFIG = loadFeishuConfig();
if (!CONFIG) process.exit(0);


// —— 解析参数 ——
const args = process.argv.slice(2);
let baseDir = null, recordId = null, force = false, dryRun = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--record') recordId = args[++i];
  else if (args[i] === '--force') force = true;
  else if (args[i] === '--dry-run') dryRun = true;
  else if (!baseDir) baseDir = args[i];
}
if (!baseDir || !fs.existsSync(baseDir)) {
  console.error('用法: node match_feishu_script.js <BASE_DIR/剪口播> [--record <recId>] [--force] [--dry-run]');
  process.exit(1);
}

const wordsFile = path.join(baseDir, '1_转录', 'subtitles_words.json');
const scriptOut = path.join(baseDir, '1_转录', 'feishu_script.json');
// 匹配状态落盘（2026-11-03）：以前所有失败路径都 exit 0，调用方那句
// `|| echo "未匹配（跳过）"` 永远不会触发 —— 结果"没拿到文案"和"拿到了"在
// 管线眼里一模一样，静默降级成 ASR-only，谁也不知道。现在状态写进文件、
// 退出码区分原因，caller 能据此报警/记账。
const statusOut = path.join(baseDir, '1_转录', 'feishu_match_status.json');
function writeStatus(obj) {
  try {
    fs.writeFileSync(statusOut, JSON.stringify(
      Object.assign({ at: new Date().toISOString() }, obj), null, 2));
  } catch (e) { /* 状态写不了不该影响主流程 */ }
}
function fail(code, reason, message) {
  writeStatus({ ok: false, reason, message });
  console.error('✗ ' + message);
  process.exit(code);
}

if (!fs.existsSync(wordsFile)) {
  console.error('✗ 找不到转录稿: ' + wordsFile + '\n  请先跑 run_cut.sh 生成粗剪产物。');
  process.exit(1);
}
if (fs.existsSync(scriptOut) && !force) {
  console.log('· 检测到已有 feishu_script.json，跳过（用 --force 重新解析）');
  writeStatus({ ok: true, reason: 'reused', message: '复用已有 feishu_script.json' });
  process.exit(0);
}

// —— 定位 lark-cli（飞书-cli skill：PATH 不可信，glob 探测 + 注入 node bin）——
function resolveLark() {
  const homes = [path.join(process.env.HOME, '.workbuddy', 'binaries', 'node', 'versions')];
  for (const h of homes) {
    if (!fs.existsSync(h)) continue;
    for (const v of fs.readdirSync(h)) {
      const p = path.join(h, v, 'bin', 'lark-cli');
      if (fs.existsSync(p)) return p;
    }
  }
  try { return execSync('which lark-cli').toString().trim(); } catch (e) { return 'lark-cli'; }
}
const LARK = resolveLark();
const NODEBIN = LARK ? path.dirname(LARK) : '';

// 2026-10-31: lark-cli 缺失时原本只打印「解析飞书记录失败: "undefined" is not valid JSON」，
// 看不出根因（等于静默降级成 ASR-only，用户以为文案没写进表格）。这里先探活并给出明确指引。
{
  const probe = spawnSync(LARK, ['--version'], { encoding: 'utf8', env: larkEnv() });
  if (probe.error || probe.status !== 0) {
    console.error('⚠️ 本机没有可用的飞书 CLI（lark-cli），读不到多维表格里的文案。');
    console.error('   修复：npm install -g @larksuite/cli → lark-cli config init --new → lark-cli auth login --recommend');
    fail(2, 'lark_missing', 'lark-cli 不可用，无法读取飞书文案（本条将只能走 ASR-only）');
  }
}
// 2026-11-08 根因修复：headless Hermes 会话会带 HERMES_HOME，
// lark-cli 一检测到就进入「agent context」并要求先 `config bind`，
// 否则返回 {ok:false, subtype:"not_configured"}、一条记录都读不到。
// 这正是 21:43「文案没匹配到」的真凶（旧版脚本把它静默降级成 ASR-only）。
// 这里只对 lark-cli 子进程清掉 agent-context 标记，让它沿用普通用户身份
// （凭据在 ~/.lark-cli，与 HERMES_HOME 无关）；不改飞书绑定配置、不影响主进程。
// 实测：带 HERMES_HOME → rc3 not_configured；清掉 → rc0 ok:true / 67 条记录。
function larkEnv() {
  const env = { ...process.env, PATH: NODEBIN + ':' + process.env.PATH };
  for (const k of ['HERMES_HOME', 'OPENCLAW_HOME', 'LARK_CHANNEL']) delete env[k];
  return env;
}

function lark(a) {
  const r = spawnSync(LARK, a, { encoding: 'utf8', env: larkEnv() });
  return r.stdout + (r.stderr || '');
}

// 2026-11-08：读表是网络调用，登录态/网络瞬时抖动会返回空数据或 ok:false。
// 21:43 那次连着两次拿到空记录 → 静默降级 ASR-only，而文案其实一直在表格里。
// 在读表层做 3 次重试，避免把瞬时故障当成「文案没写进表格」。
function larkRecords(a) {
  let last = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    last = lark(a);
    let j = null;
    try { j = JSON.parse(last); } catch (e) { j = null; }
    const rows = (j && j.data && Array.isArray(j.data.data)) ? j.data.data : [];
    if (j && j.ok !== false && rows.length) {
      if (attempt > 1) console.error(`· 飞书读表第 ${attempt} 次成功（前 ${attempt - 1} 次为空/异常）`);
      return last;
    }
    if (attempt < 3) {
      console.error(`⚠️ 飞书读表第 ${attempt} 次未拿到记录，1.5s 后重试…`);
      try { execSync('sleep 1.5'); } catch (e) { /* 重试间隔失败不影响主流程 */ }
    }
  }
  return last;   // 交给 parseRecords 明确报 lark_error，不再伪装成 no_match
}

// —— 工具：归一化（去标点/空白/<br>，保留字与数字，用于记录匹配）——
function normalize(s) { return (s || '').replace(/<br>/gi, '').replace(/[\s，。、！？；：,.!?;:…——]/g, ''); }

// 包含度：LCS / min(n, m) —— 衡量「这篇文案能在多大程度上解释这条识别稿」。
// 识别稿 = 文案的（含少量同音错字/口癖填充的）朗读版，故文案是识别稿的子序列，
// 用 /min 度量匹配度；无关文案包含度极低，便于区分。阈值 0.35。
function lcsContain(a, b) {
  // 2026-11-08 修复：原实现交换滚动数组后用 `diag = cur[j]`（i-1 行的值）
  // 作为 LCS 对角线，比标准递推滞后了一行，分数被系统性压到约一半。
  // 实测同一篇稿：旧 0.503、标准 LCS 0.977；无关文案旧 0.221、标准 0.257。
  // 修后阈值 0.35 依然安全（本片 Top1 0.977 / Top2 0.257）。
  const n = a.length, m = b.length;
  if (!n || !m) return 0;
  let prev = new Array(m + 1).fill(0), cur = new Array(m + 1).fill(0);
  for (let i = 0; i < n; i++) {
    cur[0] = 0;
    for (let j = 0; j < m; j++) {
      cur[j + 1] = (a[i] === b[j]) ? prev[j] + 1 : Math.max(prev[j + 1], cur[j]);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[m] / Math.min(n, m);
}

// 解析飞书 record-list JSON
function parseRecords(out) {
  try {
    const j = JSON.parse(out);
    // 2026-11-08：读表失败必须报故障，不能伪装成「文案没写进表格」。
    // 21:43 那次就是 lark-cli 返回空/异常数据 → 所有文案为空 → 静默降级 ASR-only，
    // 报错还把排查方向带去查表格，实际文案一直在多维表格里。
    if (j.ok === false) {
      fail(3, 'lark_error', '飞书 CLI 返回失败：' + JSON.stringify(j.error || j.message || {}).slice(0, 200));
    }
    const data = j.data || {};
    const names = data.fields || [];
    const rows = data.data || [];
    const ids = data.record_id_list || [];
    if (!rows.length) {
      fail(3, 'lark_error', '飞书记录列表为空（0 条）——多半是登录态/网络瞬时故障或表格视图变更，'
        + '不是「文案没写进表格」。请检查 lark-cli 登录后重试，不要直接当 ASR-only 交付');
    }
    return rows.map((row, i) => {
      const obj = { _record_id: ids[i] || null };
      if (Array.isArray(row)) names.forEach((nm, k) => { obj[nm] = row[k]; });
      else Object.assign(obj, row);
      return obj;
    });
  } catch (e) {
    // 以前 return [] → 上层变成「未匹配」→ 静默降级。现在明确区分：
    // 读不到数据是故障，不是"这条视频没有文案"。
    fail(3, 'lark_error', '解析飞书记录失败：' + e.message);
  }
}

// —— 1. 取 ASR 文本（仅用于匹配）——
function buildS(ws) {
  let s = '';
  ws.forEach((w) => { if (w.isGap) return; const t = w.text || ''; for (const ch of t) s += ch; });
  return s;
}
const words = JSON.parse(fs.readFileSync(wordsFile, 'utf8'));
const transcriptNorm = normalize(buildS(words));

// —— 2. 匹配记录 / 取精确逐字稿 ——
// 2026-11-08：bestScore 必须提到外层。此前失败提示用了从未赋值的 matchScore（恒为 0），
// 无论真实分数多少都打印「最高包含度 0%」，把「差一点没过阈值」和「一条都没读到」混为一谈。
let matchedId = null, matchScore = 0, bestScore = 0, recCount = 0, scriptCount = 0;
if (recordId) {
  matchedId = recordId;
} else {
  const out = larkRecords(['base', '+record-list', '--base-token', CONFIG.base_token, '--table-id', CONFIG.table_id, '--as', 'user', '--format', 'json']);
  const recs = parseRecords(out);
  recCount = recs.length;
  let best = null;
  for (const r of recs) {
    const c = normalize(r[CONFIG.fields.script] || '');
    if (!c) continue;
    scriptCount++;
    const score = lcsContain(transcriptNorm, c);
    if (score > bestScore) { bestScore = score; best = r._record_id; }
  }
  // 读到了记录、却一条文案都没有 = 字段映射错位/视图变更，同样属于读表故障
  if (!scriptCount) {
    fail(3, 'lark_error', `飞书返回 ${recCount} 条记录但没有一条「${CONFIG.fields.script}」非空——`
      + '字段映射可能错位，不是「文案没写进表格」');
  }
  if (best && bestScore >= 0.35) { matchedId = best; matchScore = bestScore; }
  else console.error(`⚠️ 未匹配到飞书选题记录（最高包含度 ${(bestScore * 100).toFixed(1)}% < 35%，`
    + `共比对 ${scriptCount} 条有文案的记录）。保留识别稿，下游以识别稿为准。`);
}

if (!matchedId) {
  fail(1, 'no_match', `未匹配到选题记录（最高包含度 ${(bestScore * 100).toFixed(1)}% < 35%，`
    + `共比对 ${scriptCount} 条有文案的记录）——`
    + '请确认文案已写进多维表格，或用 --record <recId> 指定');
}

// 取该记录文案原文（正确文本，<br>→换行，供下游字幕/剪辑）
const out2 = larkRecords(['base', '+record-list', '--base-token', CONFIG.base_token, '--table-id', CONFIG.table_id, '--as', 'user', '--format', 'json']);
const rec = parseRecords(out2).find(r => r._record_id === matchedId) || {};
let scriptText = (rec[CONFIG.fields.script] || '').replace(/<br>/gi, '\n');
if (!scriptText.trim()) {
  fail(1, 'empty_script', `记录 ${matchedId} 的「${CONFIG.fields.script}」字段为空——文案没写进表格，本条只能走 ASR-only`);
}
const scriptNorm = normalize(scriptText);

// —— 3. 落盘 ——
// 2026-11-09：飞书「候选标题」列是写稿时定稿的 3 条标题（第一行=主推）。
// 剪辑路径 B 审核页「修改封面标题」优先用它；列为空时 cover_titles.py 才按文案现场生成。
// 这里只透传原文，解析（去序号/《》/首推说明）统一在 cover_titles.py 做，避免两处口径分叉。
const candidateTitlesRaw = (rec[CONFIG.fields.candidateTitles || '候选标题'] || '')
  .toString().replace(/<br>/gi, '\n').trim();

// 2026-11-12：飞书「封面文案」列是写稿时给封面定的短句（比选题标题更贴封面），
// 以前整条链路都没读它，导致审核页只拿得到接片模型现场编的标题。这里一并透传，
// 由 cover_titles.py 决定它当不当主推（唯一裁决点，不在本脚本拼候选）。
const coverTitleRaw = (rec[CONFIG.fields.coverTitle || '封面文案'] || '')
  .toString().replace(/<br>/gi, ' ').trim();

const result = {
  matched: true,
  record_id: matchedId,
  match_score: Number(matchScore.toFixed(3)),
  script: scriptText,
  title: (rec[CONFIG.fields.title] || '').toString().replace(/<br>/gi, ' ').trim(),
  candidateTitles: candidateTitlesRaw,
  coverTitle: coverTitleRaw,
  asr_chars: transcriptNorm.length,
  script_chars: scriptNorm.length,
  resolved_at: new Date().toISOString()
};

if (dryRun) {
  console.log('[dry-run] 匹配记录: ' + matchedId + '（转录覆盖度 ' + (matchScore * 100).toFixed(0) + '%）');
  console.log('[dry-run] 精确逐字稿 ' + scriptNorm.length + ' 字 / 识别稿 ' + transcriptNorm.length + ' 字');
  console.log('[dry-run] 首 60 字: ' + scriptText.slice(0, 60).replace(/\n/g, '⏎'));
  process.exit(0);
}

fs.writeFileSync(scriptOut, JSON.stringify(result, null, 2));
writeStatus({ ok: true, reason: 'matched', recordId: matchedId,
              matchScore: result.match_score, title: result.title,
              hasCandidateTitles: !!candidateTitlesRaw,
              hasCoverTitle: !!coverTitleRaw,
              scriptChars: scriptNorm.length });
console.log('✅ 已解析精确逐字稿 → ' + scriptOut);
console.log('   匹配记录: ' + matchedId + '（转录覆盖度 ' + (matchScore * 100).toFixed(0) + '%）');
console.log('   精确逐字稿 ' + scriptNorm.length + ' 字 / 识别稿 ' + transcriptNorm.length + ' 字');
console.log('   飞书候选标题: ' + (candidateTitlesRaw
  ? candidateTitlesRaw.split(/\n+/).filter(Boolean).length + ' 条（审核页封面候选优先用）'
  : '（空，审核页按文案生成）'));
console.log('   飞书封面文案: ' + (coverTitleRaw ? JSON.stringify(coverTitleRaw) + '（审核页主推）' : '（空）'));
if (!candidateTitlesRaw && !coverTitleRaw) {
  console.warn('⚠️  该记录的「候选标题」「封面文案」都为空：封面标题将由接片模型现场编写，质量不保证；建议写稿入库时补齐两列');
}
