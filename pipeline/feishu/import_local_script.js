#!/usr/bin/env node
/**
 * import_local_script.js —— 把「本地兜底找到的文案」补录进飞书多维表格（2026-11-20）
 *
 * 背景：飞书没匹配到文案时，run_cut.sh 会去本地文件夹找（match_local_script.js）。
 * 找到了能救这一条，但表格里仍然缺这一篇 —— 下次还得靠本地兜底。本脚本把这篇补录回表格：
 *   · 表格里已有高度相似的文案（≥92%）→ 不重复建，直接绑定那条记录
 *   · 表格里有同名「选题标题」且「文案」为空 → 补写进那条（不新建）
 *   · 都没有 → 新建一条（选题标题 / 文案 / 稿件来源）
 * 补录成功后用 match_feishu_script.js --record <id> 重新绑定，下游拿到 record_id
 * （发布/回写「已剪辑」/封面两列都能用），并在 feishu_script.json 留 imported_from_local 痕迹。
 *
 * 纪律：只补录、不改已有文案；失败不阻塞管线（调用方 `|| echo`）；可 --dry-run 只打印请求。
 *
 * 用法：node import_local_script.js <BASE_DIR/剪口播> [--dry-run] [--force] [--no-bind]
 *       [--min-score 0.6]
 * 环境：FEISHU_IMPORT_LOCAL=0 关闭整步（run_cut.sh 读）；FEISHU_IMPORT_MIN_SCORE 改门坎
 *
 * 退出码：0=完成/无事可做 · 1=补录失败 · 2=参数或前置缺失
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execSync, spawnSync } = require('child_process');

const SCRIPT_DIR = __dirname;
const SKILL_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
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


// —— 参数 ——
const args = process.argv.slice(2);
let baseDir = null, dryRun = false, force = false, noBind = false;
let minScore = Number(process.env.FEISHU_IMPORT_MIN_SCORE || 0.6);
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dry-run') dryRun = true;
  else if (a === '--force') force = true;
  else if (a === '--no-bind') noBind = true;
  else if (a === '--min-score') minScore = parseFloat(args[++i]) || minScore;
  else if (!baseDir) baseDir = a;
  else { console.error('未知参数: ' + a); process.exit(2); }
}
if (!baseDir || !fs.existsSync(baseDir)) {
  console.error('用法: node import_local_script.js <BASE_DIR/剪口播> [--dry-run] [--force] [--no-bind] [--min-score 0.6]');
  process.exit(2);
}

const scriptFile = path.join(baseDir, '1_转录', 'feishu_script.json');
const resultFile = path.join(baseDir, '1_转录', '文案入库结果.json');
const statusFile = path.join(baseDir, '1_转录', 'feishu_match_status.json');

function readJson(p, d) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } }
function writeJson(p, o) { try { fs.writeFileSync(p, JSON.stringify(o, null, 2)); } catch (e) { /* 报告写不了不影响主流程 */ } }

const fei = readJson(scriptFile, null);
if (!fei) { console.log('· 没有 feishu_script.json（本条没拿到文案），跳过补录'); process.exit(0); }
if (fei.source !== 'local') {
  console.log('· 文案来自飞书表（source=' + (fei.source || 'feishu') + '），无需补录');
  process.exit(0);
}
if (!fei.script || !String(fei.script).trim()) { console.error('⚠️ 本地文案内容为空，跳过补录'); process.exit(0); }

// 幂等：上次已补录成功就不再重复（--force 可重试）
const prevResult = readJson(resultFile, null);
if (!force && prevResult && prevResult.ok && prevResult.record_id) {
  console.log('· 已补录过（record ' + prevResult.record_id + '），跳过（--force 可重试）');
  process.exit(0);
}

// 低置信度不往表格里写：宁可让这条走本地兜底，也别把别的稿子灌进选题库
const score = Number(fei.match_score || 0);
if (score < minScore) {
  const msg = `本地文案匹配度 ${(score * 100).toFixed(0)}% < 补录门坎 ${(minScore * 100).toFixed(0)}%，不写入飞书表`;
  console.warn('⚠️ ' + msg + '（确认是这条就用 --min-score 降低门坎，或 --force 指定文件重跑）');
  writeJson(resultFile, { ok: false, action: 'skipped_low_confidence', at: new Date().toISOString(),
    match_score: fei.match_score, min_score: minScore, local_path: fei.local_path || null, message: msg });
  process.exit(0);
}

// —— lark-cli（PATH 不可信；与 match_feishu_script.js 同款探测 + 清 agent-context 标记）——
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
function larkEnv() {
  const env = { ...process.env, PATH: NODEBIN + ':' + process.env.PATH };
  for (const k of ['HERMES_HOME', 'OPENCLAW_HOME', 'LARK_CHANNEL']) delete env[k];
  return env;
}
function lark(a) {
  const r = spawnSync(LARK, a, { encoding: 'utf8', env: larkEnv(), maxBuffer: 32 * 1024 * 1024 });
  // 优先纯 stdout（JSON 解析要靠它）；stdout 为空时才回退 stderr 里的错误信息
  return (r.stdout || '') || (r.stderr || '');
}

{
  const probe = spawnSync(LARK, ['--version'], { encoding: 'utf8', env: larkEnv() });
  if (probe.error || probe.status !== 0) {
    console.warn('⚠️ 飞书 CLI 不可用，本地文案无法补录（本条继续用本地文案）：' + (probe.error && probe.error.message || ''));
    writeJson(resultFile, { ok: false, action: 'failed', reason: 'lark_missing', at: new Date().toISOString() });
    process.exit(1);
  }
}

// —— 文本工具 ——
function normalize(s) {
  return (s || '').replace(/<br>/gi, '').replace(/[\s\u3000，。、！？；：,.!?;:…—–\-“”‘’"'（）()\[\]【】《》<>~～]/g, '').toLowerCase();
}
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
// 两篇文案的相似度（按较短一篇归一化）
function sim(a, b) { const n = Math.min(a.length, b.length); return n ? lcsLen(a, b) / n : 0; }

function larkRecords(a) {
  let last = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    last = lark(a);
    let j = null;
    try { j = JSON.parse(last); } catch (e) { j = null; }
    const rows = (j && j.data && Array.isArray(j.data.data)) ? j.data.data : [];
    if (j && j.ok !== false && rows.length) return last;
    if (attempt < 3) { try { execSync('sleep 1.5'); } catch (e) { /* ignore */ } }
  }
  return last;
}
function parseRecords(out) {
  try {
    const j = JSON.parse(out);
    if (j.ok === false) return { error: '飞书 CLI 返回失败：' + JSON.stringify(j.error || j.message || {}).slice(0, 200) };
    const data = j.data || {};
    const names = data.fields || [];
    const rows = data.data || [];
    const ids = data.record_id_list || [];
    if (!rows.length) return { error: '飞书记录列表为空（0 条）——多半是登录态/网络瞬时故障' };
    return {
      rows: rows.map((row, i) => {
        const obj = { _record_id: ids[i] || null };
        if (Array.isArray(row)) names.forEach((nm, k) => { obj[nm] = row[k]; });
        else Object.assign(obj, row);
        return obj;
      }),
    };
  } catch (e) {
    return { error: '解析飞书记录失败：' + e.message };
  }
}
const listArgs = ['base', '+record-list', '--base-token', CONFIG.base_token, '--table-id', CONFIG.table_id, '--as', 'user', '--format', 'json'];

// —— 1. 读全表（去重 / 找同名空文案行）——
const listed = parseRecords(larkRecords(listArgs));
if (listed.error) {
  console.warn('⚠️ 读飞书表失败，跳过补录（本条继续用本地文案）：' + listed.error);
  writeJson(resultFile, { ok: false, action: 'failed', reason: 'read_error', message: listed.error, at: new Date().toISOString() });
  process.exit(1);
}
const rows = listed.rows;
const F = CONFIG.fields;
const localNorm = normalize(fei.script);
const localTitle = String(fei.title || '').trim();
const titleNorm = normalize(localTitle);

let duplicate = null, emptyTitleRow = null, bestSim = 0;
for (const r of rows) {
  const recScript = String(r[F.script] || '');
  const recNorm = normalize(recScript);
  if (recNorm) {
    // 长度差太大直接跳过，省 LCS
    if (recNorm.length > localNorm.length * 2.2 || localNorm.length > recNorm.length * 2.2) continue;
    const s = sim(localNorm, recNorm);
    if (s > bestSim) bestSim = s;
    if (!duplicate && s >= 0.92) duplicate = { row: r, score: s };
  } else if (!emptyTitleRow && titleNorm.length >= 4) {
    const tNorm = normalize(String(r[F.title] || ''));
    if (tNorm && tNorm === titleNorm) emptyTitleRow = r;
  }
}

// —— 2. 落库 ——
const sourceNote = '本地文件夹自动入库（' +
  (fei.local_path ? path.basename(fei.local_path) : '本地文案') + '）';
const scriptCell = String(fei.script).replace(/\r\n?/g, '\n').replace(/\n/g, '<br>');

const fieldsToWrite = {};
fieldsToWrite[F.script] = scriptCell;
if (localTitle) fieldsToWrite[F.title] = localTitle;
fieldsToWrite[F.origin || '稿件来源'] = sourceNote;   // 表里没这列会被下方字段校验剔掉

// 只写表里真实存在、且可写的字段（防字段改名/新增后请求被拒）。
// 字段清单读不到时按配置照写（别把全部字段都删光，那会发一个空请求出去）。
{
  let real = null;
  try {
    const fl = JSON.parse(lark(['base', '+field-list', '--base-token', CONFIG.base_token,
      '--table-id', CONFIG.table_id, '--as', 'user', '--format', 'json']));
    real = ((fl.data && fl.data.fields) || []).map(f => f.name);
  } catch (e) { real = null; }
  if (real && real.length) {
    for (const k of Object.keys(fieldsToWrite)) {
      if (!real.includes(k)) delete fieldsToWrite[k];
    }
  } else {
    console.warn('· 字段清单读取失败，按 feishu_config.json 的映射直接写（字段改名时会失败）');
  }
}

let action = '', recordId = null;
if (duplicate) {
  action = 'skipped_existing';
  recordId = duplicate.row._record_id || null;
  console.log(`· 表里已有高度相似文案（相似度 ${(duplicate.score * 100).toFixed(0)}%，record ${recordId}），不重复新建`);
} else if (emptyTitleRow) {
  action = 'filled_existing_row';
  recordId = emptyTitleRow._record_id || null;
  console.log(`· 表里已有同名选题「${localTitle}」且文案为空（record ${recordId}），把文案补写进这条`);
  if (dryRun) {
    console.log('[dry-run] +record-upsert --record-id ' + recordId + ' \\');
    console.log('  --json ' + JSON.stringify(fieldsToWrite));
  } else {
    const res = lark(['base', '+record-upsert', '--base-token', CONFIG.base_token, '--table-id', CONFIG.table_id,
      '--as', 'user', '--json', JSON.stringify(fieldsToWrite)]);
    if (!/"ok"\s*:\s*true/.test(res)) {
      console.error('⚠️ 补写已有记录失败：' + res.slice(0, 300));
      writeJson(resultFile, { ok: false, action: 'failed', reason: 'upsert_failed', record_id: recordId, at: new Date().toISOString() });
      process.exit(1);
    }
    console.log('✅ 已补写「文案」到已有记录：' + recordId);
  }
} else {
  action = 'created';
  if (dryRun) {
    console.log('[dry-run] +record-batch-create 将新建一条：');
    console.log('  ' + JSON.stringify({ create_records: [fieldsToWrite] }));
  } else {
    const res = lark(['base', '+record-batch-create', '--base-token', CONFIG.base_token, '--table-id', CONFIG.table_id,
      '--as', 'user', '--json', JSON.stringify({ create_records: [fieldsToWrite] })]);
    let ok = false, j = null;
    try {
      j = JSON.parse(res);
      ok = j.ok !== false;
    } catch (e) {
      // stdout 混了非 JSON 噪声时别误判成失败（真失败不会有 record_id/records）
      ok = /"record_id"/.test(res) || /"records"\s*:/.test(res);
    }
    if (!ok) {
      console.error('⚠️ 新建飞书记录失败：' + res.slice(0, 300));
      writeJson(resultFile, { ok: false, action: 'failed', reason: 'create_failed', at: new Date().toISOString() });
      process.exit(1);
    }
    recordId = findRecordId(j);
    if (!recordId) {
      // 兜底：回读一次，按「文案 + 标题」精确找
      const relist = parseRecords(larkRecords(listArgs));
      if (!relist.error) {
        const hit = relist.rows.find(r => normalize(String(r[F.script] || '')) === localNorm
          && (!localTitle || normalize(String(r[F.title] || '')) === titleNorm));
        if (hit) recordId = hit._record_id;
      }
    }
    console.log('✅ 已新建飞书选题记录' + (recordId ? '：' + recordId : '（未回读到 record_id）'));
  }
}

function findRecordId(obj) {
  const out = [];
  (function walk(o) {
    if (!o) return;
    if (typeof o === 'string') { if (/^rec[0-9A-Za-z]{8,}$/.test(o)) out.push(o); return; }
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (typeof o === 'object') {
      for (const k of Object.keys(o)) {
        if (k === 'record_id' && typeof o[k] === 'string') out.push(o[k]);
        else walk(o[k]);
      }
    }
  })(obj);
  return out[0] || null;
}

if (!dryRun) writeJson(resultFile, {
  ok: action !== 'failed',
  action, record_id: recordId,
  match_score: fei.match_score,
  duplicate_best_sim: Number(bestSim.toFixed(3)),
  local_path: fei.local_path || null,
  local_block: fei.local_block || null,
  title: localTitle || null,
  fields: Object.keys(fieldsToWrite),
  at: new Date().toISOString(),
});

// —— 3. 重新绑定到这条飞书记录（下游拿到 record_id，可回写「已剪辑」）——
if (!dryRun && recordId && !noBind) {
  const bind = spawnSync('node', [path.join(SCRIPT_DIR, 'match_feishu_script.js'), baseDir, '--force', '--record', recordId],
    { encoding: 'utf8', env: process.env });
  if (bind.status === 0) {
    console.log('✅ 已重新绑定飞书记录：' + recordId);
    // 留一条「这篇是从本地补录进来的」痕迹，便于事后追
    const f2 = readJson(scriptFile, null);
    if (f2) {
      f2.imported_from_local = true;
      f2.local_path = fei.local_path || f2.local_path || null;
      f2.local_block = fei.local_block || f2.local_block || null;
      // --record 绑定不走匹配循环，match_score 会被写成 0；把本地匹配度补回来（仅展示/审计用）
      if (!Number(f2.match_score)) f2.match_score = fei.match_score;
      writeJson(scriptFile, f2);
    }
    const st = readJson(statusFile, {});
    if (st && typeof st === 'object') {
      st.importedFromLocal = true;
      st.localPath = fei.local_path || null;
      if (!Number(st.matchScore)) st.matchScore = fei.match_score;
      writeJson(statusFile, st);
    }
  } else {
    console.warn('⚠️ 重新绑定失败（下游仍可用本地文案，但无 record_id 回写）：' + (bind.stdout || '') + (bind.stderr || '').slice(0, 200));
    // 至少把 record_id 写进 feishu_script.json，别丢掉刚建的记录
    const f2 = readJson(scriptFile, null);
    if (f2) {
      f2.record_id = recordId;
      f2.imported_from_local = true;
      f2.local_path = fei.local_path || null;
      f2.local_block = fei.local_block || null;
      if (!Number(f2.match_score)) f2.match_score = fei.match_score;
      writeJson(scriptFile, f2);
    }
  }
}

process.exit(0);
