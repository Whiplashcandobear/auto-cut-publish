#!/usr/bin/env node
/**
 * mark_cut_done.js —— 剪完一条视频后回写飞书多维表格：把该选题记录的「已剪辑」置为勾选。
 *
 * 方向：写（状态回写）。只写「已剪辑」，不碰文案/标题/已拍摄/是否发布等其他字段。
 * 与 match_feishu_script.js（读文案）、publish_to_feishu.js（已拍摄/是否发布+发布包）分工。
 *
 * 用法:
 *   node mark_cut_done.js <BASE_DIR/剪口播> [--record <recId>] [--dry-run]
 *
 * 记录定位：优先 --record；否则读 <BASE_DIR>/1_转录/feishu_script.json 的 record_id
 * （match_feishu_script.js 匹配后已写入）。文案模式下剪完自动回写；ASR-only 兜底
 * （无飞书匹配）时提示未匹配，不阻塞。
 */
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


const args = process.argv.slice(2);
let baseDir = null, recordId = null, dryRun = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--record') recordId = args[++i];
  else if (args[i] === '--dry-run') dryRun = true;
  else if (!baseDir) baseDir = args[i];
}
if (!baseDir || !fs.existsSync(baseDir)) {
  console.error('用法: node mark_cut_done.js <BASE_DIR/剪口播> [--record <recId>] [--dry-run]');
  process.exit(1);
}
if (!CONFIG.fields.cut) {
  console.error('[mark_cut_done] feishu_config.json 缺少 fields.cut（「已剪辑」列）配置');
  process.exit(1);
}

// —— 定位 lark-cli ——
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
function lark(a) {
  const r = spawnSync(LARK, a, { encoding: 'utf8', env: { ...process.env, PATH: NODEBIN + ':' + process.env.PATH } });
  return r.stdout + (r.stderr || '');
}

// —— 定位记录：--record > feishu_script.json ——
if (!recordId) {
  const feishuFile = path.join(baseDir, '1_转录', 'feishu_script.json');
  if (fs.existsSync(feishuFile)) {
    try {
      const f = JSON.parse(fs.readFileSync(feishuFile, 'utf8'));
      if (f.matched && f.record_id) recordId = f.record_id;
      else if (f.matched && f.source === 'local') console.log('· 文案来自本地文件夹兜底（无飞书记录），跳过「已剪辑」回写；需要回写用 --record <recId>。');
      else if (!f.matched) console.error('⚠️ 该视频未匹配到飞书文案记录（ASR-only 兜底），无「已剪辑」可回写。需要的话用 --record <recId> 手动指定。');
    } catch (e) { console.error('⚠️ 读取 feishu_script.json 失败: ' + e.message); }
  } else {
    console.error('⚠️ 未找到 1_转录/feishu_script.json（先跑 analysis 匹配文案，或用 --record <recId>）。');
  }
}
if (!recordId) process.exit(1);

const cutField = CONFIG.fields.cut;
console.log(`▶ 回写飞书「${cutField}」: record ${recordId} = 已剪辑`);
if (dryRun) { console.log('· --dry-run，未实际写入'); process.exit(0); }

const upd = { update_records: { [recordId]: { [cutField]: true } } };
const res = lark(['base', '+record-batch-update', '--base-token', CONFIG.base_token,
  '--table-id', CONFIG.table_id, '--as', 'user', '--json', JSON.stringify(upd)]);
const ok = /"ok"\s*:\s*true/.test(res);
console.log(ok ? '✅ 已回写「已剪辑」到飞书多维表格' : '⚠️ 飞书回写结果:\n' + res.slice(0, 400));
process.exit(ok ? 0 : 1);
