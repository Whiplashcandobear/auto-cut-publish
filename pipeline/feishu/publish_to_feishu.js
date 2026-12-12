#!/usr/bin/env node
/**
 * 半自动发布层 · 飞书多维表格状态回写 + 三平台发布包生成（方案 §六）
 *
 * 与「匹配/解析」步骤分工（方案 §流程步骤3）：
 *   - match_feishu_script.js：从飞书【读取】文案，仅做记录匹配 + 解析精确逐字稿（方向：读）
 *   - 本脚本：把剪辑/发布【状态】回写飞书（已拍摄 / 是否发布），并基于飞书文案生成三平台发布包
 *
 * 注意：逐字稿【不】回写飞书——飞书里存的是用户精心写的「文案」(正确文本)，是上游输入，
 *       不是下游产物。ASR 转录稿只保存在本地流水线工作区（subtitles_words.json，识别稿）。
 *
 * 用法: node publish_to_feishu.js <BASE_DIR/剪口播> [--record <recId>] [--dry-run] [--published]
 *   --published  同时把「是否发布」置 true（实际发布那一刻调用）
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


const args = process.argv.slice(2);
let baseDir = null, recordId = null, dryRun = false, markPublished = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--record') recordId = args[++i];
  else if (args[i] === '--dry-run') dryRun = true;
  else if (args[i] === '--published') markPublished = true;
  else if (!baseDir) baseDir = args[i];
}
if (!baseDir || !fs.existsSync(baseDir)) {
  console.error('用法: node publish_to_feishu.js <BASE_DIR/剪口播> [--record <recId>] [--dry-run] [--published]');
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

function normalize(s) { return (s || '').replace(/<br>/gi, '').replace(/[\s，。、！？；：,.!?;:…]/g, ''); }
function lcsRatio(a, b) {
  const n = a.length, m = b.length;
  if (!n || !m) return 0;
  let prev = new Array(m + 1).fill(0); // dp[i+1][*]
  let cur = new Array(m + 1).fill(0);  // dp[i][*]
  for (let i = 0; i < n; i++) {
    let diag = 0; // dp[i+1][j-1]，j=0 时为 0
    for (let j = 0; j < m; j++) {
      const tmp = cur[j];
      cur[j] = (a[i] === b[j]) ? diag + 1 : Math.max(prev[j], cur[j - 1] || 0);
      diag = tmp;
    }
    [prev, cur] = [cur, prev];
  }
  return prev[m - 1] / Math.max(n, m);
}

// 包含度：LCS / min(n, m) —— 耐同音替换，区分「对应文案」与「无关文案」
function lcsContain(a, b) {
  const n = a.length, m = b.length;
  if (!n || !m) return 0;
  let prev = new Array(m + 1).fill(0), cur = new Array(m + 1).fill(0);
  for (let i = 0; i < n; i++) {
    let diag = 0;
    for (let j = 0; j < m; j++) {
      const tmp = cur[j];
      cur[j] = (a[i] === b[j]) ? diag + 1 : Math.max(prev[j], cur[j - 1] || 0);
      diag = tmp;
    }
    [prev, cur] = [cur, prev];
  }
  return prev[m - 1] / Math.min(n, m);
}
function parseRecords(out) {
  try {
    const j = JSON.parse(out);
    const data = j.data || {};
    const names = data.fields || [];
    const rows = data.data || [];
    const ids = data.record_id_list || [];
    return rows.map((row, i) => {
      const obj = { _record_id: ids[i] || null };
      if (Array.isArray(row)) names.forEach((nm, k) => { obj[nm] = row[k]; });
      else Object.assign(obj, row);
      return obj;
    });
  } catch (e) { console.error('⚠️ 解析飞书记录失败: ' + e.message); return []; }
}

// —— 1. 取转录稿（用于匹配记录）——
const wordsFile = path.join(baseDir, '1_转录', 'subtitles_words.json');
let transcript = '';
if (fs.existsSync(wordsFile)) {
  const words = JSON.parse(fs.readFileSync(wordsFile, 'utf8'));
  transcript = words.filter(w => !w.isGap).map(w => w.text || '').join('');
}

// —— 2. 匹配 base 记录 ——
let matched = null;
if (recordId) {
  matched = { id: recordId, note: '（--record 指定）' };
} else {
  const out = lark(['base', '+record-list', '--base-token', CONFIG.base_token, '--table-id', CONFIG.table_id, '--as', 'user', '--format', 'json']);
  const recs = parseRecords(out);
  const T = normalize(transcript);
  let best = null, bestScore = 0;
  for (const r of recs) {
    const c = normalize(r[CONFIG.fields.script] || '');
    if (!c) continue;
    const score = lcsContain(T, c);
    if (score > bestScore) { bestScore = score; best = r._record_id; }
  }
  if (best && bestScore >= 0.35) matched = { id: best, score: bestScore };
  else console.error(`⚠️ 未找到匹配的选题记录（最高包含度 ${(bestScore * 100).toFixed(0)}% < 35%），请用 --record <recId> 指定。`);
}
if (!matched) process.exit(1);

// —— 3. 回写状态（仅状态，不回写逐字稿）——
const upd = { update_records: {} };
upd.update_records[matched.id] = { [CONFIG.fields.shot]: true };
if (markPublished) upd.update_records[matched.id][CONFIG.fields.published] = true;

console.log('▶ 匹配记录: ' + matched.id + (matched.score ? `（转录覆盖度 ${(matched.score * 100).toFixed(0)}%）` : ''));
console.log('▶ 回写状态: ' + CONFIG.fields.shot + '=true' + (markPublished ? ' + ' + CONFIG.fields.published + '=true' : ''));

if (dryRun) {
  console.log('\n[dry-run] 将写入: ' + JSON.stringify(upd, null, 2));
} else {
  const res = lark(['base', '+record-batch-update', '--base-token', CONFIG.base_token, '--table-id', CONFIG.table_id, '--as', 'user', '--json', JSON.stringify(upd)]);
  const ok = /"ok"\s*:\s*true/.test(res);
  console.log(ok ? '✅ 已回写飞书多维表格状态' : '⚠️ 飞书回写结果:\n' + res.slice(0, 400));
}

// —— 4. 生成三平台发布包（标题/简介/标签 取自飞书文案字段）——
let rec = null;
const out2 = lark(['base', '+record-list', '--base-token', CONFIG.base_token, '--table-id', CONFIG.table_id, '--as', 'user', '--format', 'json']);
try { rec = parseRecords(out2).find(r => r._record_id === matched.id) || null; } catch (e) {
  console.error('⚠️ 重新读取飞书记录失败（解析异常）：' + e.message);
}
// 2026-11-03：以前这里空 catch 吞掉，rec 变 {}，标题/简介/标签全成空串，
// 发布包照常生成 —— 到发布页才发现没标题，或发出去一条无标题视频。
if (!rec) {
  console.error('❌ 取不到记录 ' + matched.id + ' 的文案字段（标题/简介/标签），发布包不能生成空包。');
  console.error('   lark-cli 返回：' + String(out2 || '').replace(/\s+/g, ' ').slice(0, 240));
  process.exit(1);
}

const title = (rec['选题标题'] || '').replace(/<br>/g, '\n').trim();
if (!title) {
  console.error('❌ 「' + CONFIG.fields.title + '」字段为空：记录 ' + matched.id + ' 没有标题。');
  console.error('   常见原因：定时任务/换设备后 lark-cli 掉登录态、字段被改名、记录被清空。');
  console.error('   发布包标题为空会被平台拒发，这里直接中止。');
  process.exit(1);
}
let intro = (rec['简介及标签'] || '').replace(/<br>/g, '\n').trim();
const tags = (rec['标签'] || '').replace(/<br>/g, ' ').trim();

// ⚠️ 2026-11-24：标签列支持三平台分套，格式为
//    抖音：#a #b #c #d #e
//    小红书：#f #g #h #i #j
//    视频号：#k #l #m #n #o
//   老记录没有平台前缀时，退回三平台共用同一串（向后兼容，不报错）。
function parsePlatformTags(raw) {
  const perPlatform = {};
  const shared = [];
  for (const line of String(raw || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(抖音|小红书|视频号)\s*[：:]\s*(.*)$/);
    if (m) perPlatform[m[1]] = m[2].trim();
    else if (line.trim()) shared.push(line.trim());
  }
  return { perPlatform, shared: shared.join(' ') };
}
const tagMap = parsePlatformTags(tags);
function tagsFor(platformName) {
  const hit = Object.keys(tagMap.perPlatform).find(k => platformName.includes(k));
  if (hit) return tagMap.perPlatform[hit];
  return tagMap.shared || tags;
}
if (Object.keys(tagMap.perPlatform).length) {
  const missing = Object.keys(CONFIG.platforms).filter(n => !Object.keys(tagMap.perPlatform).some(k => n.includes(k)));
  if (missing.length) console.warn('⚠️ 「标签」列缺少这些平台的分套，已退回共用串：' + missing.join('、'));
}

// ⚠️ 2026-10-27 升级：通用匹配任何免责声明括号（不管前缀是"个人经历分享"还是别的）
//    只要是「（...仅供参考）」或「（...不代表任何机构立场）」都删掉
intro = intro.replace(/（[^）]*仅供参考）/g, '').replace(/\s*（[^）]*不代表任何机构立场）/g, '').trim();

// ⚠️ 2026-10-28 重写：小红书标题限 20 字、视频号短标题限 10 字
// 原则：优先尊重飞书「选题标题」原文，超长时按语义分句，
//   从【前往后】累积分句，保留完整的钩子主句（而不是取逗号后的尾句残句）。
//   例：「癌症教会我：孤独不是诅咒，是打开了我的慧眼」
//     → 小红书(≤20)：「癌症教会我：孤独不是诅咒」
//     → 视频号(≤10)：「癌症教会我」
function _safeTruncate(s, maxLen) {
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  // 在最后一个句读标点/空格处收尾，不切断在词中间
  const m = cut.match(/^.*[：，,。！？\s]/);
  return (m ? m[0] : cut).replace(/[：，,。！？\s]+$/, '');
}
function shortenTitle(longTitle, maxLen = 20) {
  const t = (longTitle || '').trim();
  if (!t) return '';
  if (t.length <= maxLen) return t;

  // 按句读标点切分，标点留在前一段尾（拼回去时仍通顺）
  const segs = t.split(/(?<=[：，,。！？])/).map(s => s.trim()).filter(Boolean);
  if (segs.length <= 1) return _safeTruncate(t, maxLen);

  // 1) 从前往后贪心累加：取 ≤maxLen 的最长通顺组合
  let acc = '';
  for (const s of segs) {
    const next = acc + s;
    if (next.length <= maxLen) acc = next;
    else break;
  }
  // 去掉尾巴残留标点（逗号/句号/冒号收尾不好看）
  acc = acc.replace(/[：:，,。！？\s]+$/, '');
  // 累加结果要有基本信息量（≥ maxLen 的一半，且至少 6 字）
  if (acc.length >= Math.max(6, Math.floor(maxLen * 0.55))) return acc;

  // 2) 累加太短/没配上：保守起见直接对前半段安全截断，
  //    不要跳到中间分句（会产出"是打开了我的慧眼"这种没头没尾的残句）
  return _safeTruncate(t, maxLen);
}

// ⚠️ 2026-10-28：短标题交由 Agent（大模型）生成，不再靠脚本规则硬切。
//   Agent 在发布前读飞书长标题 + 正文语义，为每个平台写好符合长度、通顺有钩子的短标题，
//   存到 4_发布包/平台标题.json：{ "小红书": "...", "视频号": "..." }。
//   脚本优先读这个文件；文件不存在时才退到上面的保守兜底规则。
function loadAgentTitles(pkgDir) {
  try {
    const p = path.join(pkgDir, '平台标题.json');
    if (!fs.existsSync(p)) return {};
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return (j && typeof j === 'object') ? j : {};
  } catch (e) { return {}; }
}

const pkgDir = path.join(baseDir, '4_发布包');
fs.mkdirSync(pkgDir, { recursive: true });
const agentTitles = loadAgentTitles(pkgDir);

function pickTitle(platform, fallback, maxLen) {
  const a = (agentTitles[platform] || '').trim();
  if (a && a.length <= maxLen) return a;
  if (a && a.length > maxLen) {
    console.warn(`⚠️ Agent 为「${platform}」写的标题 ${a.length} 字超 ${maxLen} 字限制，已退兜底。请改短后写回 平台标题.json。`);
  }
  return fallback;
}

const xhsTitle = pickTitle('小红书', shortenTitle(title, 20), 20);
const shipinhaoShortTitle = pickTitle('视频号', shortenTitle(title, 16), 16);
if (agentTitles['小红书'] || agentTitles['视频号']) {
  console.log('📝 已采用 Agent 预生成标题（4_发布包/平台标题.json）');
}
const lines = ['# 三平台发布包\n'];
for (const [name, url] of Object.entries(CONFIG.platforms)) {
  lines.push(`## ${name}（${url}）`);
  // 小红书用短标题（限制 20 字），其他平台用长标题
  if (name.includes('小红书')) {
    lines.push(`标题: ${xhsTitle}`);
  } else {
    lines.push(`标题: ${title}`);
  }
  lines.push(`正文:\n${intro}`);
  // 视频号加短标题行
  if (name.includes('视频号')) {
    lines.push(`短标题: ${shipinhaoShortTitle}`);
  }
  lines.push(`标签: ${tagsFor(name)}\n`);
}
fs.writeFileSync(path.join(pkgDir, '发布文案.md'), lines.join('\n'));

// —— 4.5 封面进发布包（剪映 11.6 保存时会重画草稿封面，发布包里的图才是可靠落点）——
//   封面优先级：3_审核/draft_cover.jpg（build_cover.py 产出）> 剪映草稿目录里现存的 draft_cover.jpg
let coverSrc = [path.join(baseDir, '3_审核', 'draft_cover.jpg')]
  .find(p => p && fs.existsSync(p) && fs.statSync(p).size > 0);
if (!coverSrc) {
  // 兜底：用工作区名里的视频哈希反查剪映注册表的封面路径
  const JY_DRAFTS = path.join(process.env.HOME, 'Movies', 'JianyingPro', 'User Data', 'Projects', 'com.lveditor.draft');
  const hm = (path.basename(path.dirname(baseDir)) || '').match(/_([0-9a-f]{16,})_raw$/);
  if (hm) {
    try {
      const reg = JSON.parse(fs.readFileSync(path.join(JY_DRAFTS, 'root_meta_info.json'), 'utf8'));
      const e = (reg.all_draft_store || []).find(x => (x.draft_fold_path || '').includes(hm[1]) && x.draft_cover);
      if (e && fs.existsSync(e.draft_cover)) coverSrc = e.draft_cover;
    } catch (err) {}
  }
}
if (coverSrc) {
  fs.copyFileSync(coverSrc, path.join(pkgDir, '封面.jpg'));
  console.log('✅ 封面已入发布包: 封面.jpg（发布页上传自定义封面时选用）← ' + coverSrc);
} else {
  console.log('· 无封面图（先跑 build_cover.py 生成）');
}

const clip = `${title}\n\n${intro}\n\n${tags}`;
if (!dryRun) {
  // spawnSync 失败不会抛异常，要自己看 status —— 否则 pbcopy 没生效也照样喊 ✅
  const cp = spawnSync('pbcopy', [], { input: clip });
  if (cp.error || cp.status !== 0) {
    console.log('· pbcopy 未生效（' + (cp.error ? cp.error.message : 'exit ' + cp.status) +
                '），预填文案见 ' + path.join(pkgDir, '发布文案.md'));
  } else {
    console.log('✅ 已 pbcopy 预填文案（标题+简介+标签），去三平台发布页直接粘贴');
  }
}

console.log('\n▶ 三平台发布页（半自动：人登录后粘贴/选定时/点发布）:');
for (const [name, url] of Object.entries(CONFIG.platforms)) console.log(`   ${name}: ${url}`);
console.log('\n✅ 发布包已生成: ' + pkgDir);
