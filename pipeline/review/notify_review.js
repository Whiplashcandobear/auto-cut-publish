#!/usr/bin/env node
/**
 * notify_review.js —— 审核环的群通知（M4/M6 配套）
 *
 * 三个场景，一个脚本：
 *   1) 出审核链接   --url <链接>        打包上传后把「去听一遍」的通知推进群
 *   2) 回灌完成     --done <job>        路径 A（剪映）：出片后回报「去剪映验收」
 *   3) 成片复检     --final --url <链接> 路径 B：出片后发【成片音频复检】链接（可返工）
 *
 * 为什么不用 notify_group.js：那个是「文案入库」的收尾通知，参数是
 *   --title/--script/--intro/--tags/--record-id，没有 --url，也没有 done 模式（见需求文档 §5.4.1）。
 *   本脚本只负责审核环这两种消息，发送逻辑与凭证读取完全沿用 notify_group.js 的写法。
 *
 * 纪律：通知失败绝不阻塞主流程（只打 warning，永远 exit 0）。
 *
 * 用法:
 *   node notify_review.js --url "http://127.0.0.1:8793/r/<job>/?k=<token>" [--title] [--duration 233.4] [--gaps 104] [--deleted 58] [--index 1] [--total 1] [--dry-run]
 *   node notify_review.js --done --job <jobId> [--title] [--duration 142.1] [--keeps 88] [--removed "12 句/58 字"] [--index 1] [--dry-run]
 *
 * 选项：
 *   --chat-id <id>   覆盖 feishu_config.json 里的 notify.chat_id（发到别的群时用）
 *   --dry-run        只打印，不真发
 */

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');

const SKILL_ROOT = path.resolve(__dirname, '..', '..');
const CONFIG_PATH = path.join(SKILL_ROOT, 'pipeline', 'feishu', 'feishu_config.json');

const args = process.argv.slice(2);
const o = {
  url: '', done: false, final: false, asrOnly: false, job: '', title: '', duration: 0, round: 0, sha: '',
  gaps: 0, deleted: 0, keeps: 0, removed: '',
  index: 0, total: 0, chatId: '', dryRun: false,
};
for (let i = 0; i < args.length; i++) {
  switch (args[i]) {
    case '--url': o.url = args[++i] || ''; break;
    case '--done': o.done = true; break;
    case '--final': o.final = true; break;
    case '--asr-only': o.asrOnly = true; break;
    case '--round': o.round = parseInt(args[++i], 10) || 0; break;
    case '--sha': o.sha = args[++i] || ''; break;
    case '--job': o.job = args[++i] || ''; break;
    case '--title': o.title = args[++i] || ''; break;
    case '--duration': o.duration = parseFloat(args[++i]) || 0; break;
    case '--gaps': o.gaps = parseInt(args[++i], 10) || 0; break;
    case '--deleted': o.deleted = parseInt(args[++i], 10) || 0; break;
    case '--keeps': o.keeps = parseInt(args[++i], 10) || 0; break;
    case '--removed': o.removed = args[++i] || ''; break;
    case '--index': o.index = parseInt(args[++i], 10) || 0; break;
    case '--total': o.total = parseInt(args[++i], 10) || 0; break;
    case '--chat-id': o.chatId = args[++i] || ''; break;
    case '--dry-run': o.dryRun = true; break;
    case '-h': case '--help':
      console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^\/\*\*?/, '').replace(/^\s*\* ?/gm, '').trim());
      process.exit(0);
      break;
    default:
      console.error(`未知参数: ${args[i]}（--help 看用法）`);
      process.exit(0);   // 参数错也不打断主流程
  }
}

if (!o.url && !o.done) {
  console.error('要么给 --url（发链接：初剪审核或 --final 成片复检），要么给 --done（回灌完成）；都没给，跳过通知');
  process.exit(0);
}
if (o.final && !o.url) {
  console.error('--final 需要配 --url（成片复检链接）；跳过通知');
  process.exit(0);
}
if (!o.title && !o.job) {
  console.error('⚠️ 既没有 --title 也没有 --job，消息里会没有片名');
}

// ── 配置 ──────────────────────────────────────────────────
let CONFIG = {};
try { CONFIG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); }
catch (e) { console.error(`⚠️ 读不到 ${CONFIG_PATH}，跳过群通知`); process.exit(0); }

const notify = CONFIG.notify || {};
const chatId = o.chatId || notify.chat_id;
if (!notify.enabled && !o.dryRun) {
  console.log('· notify.enabled=false，跳过群通知');
  process.exit(0);
}
if (!notify.app_id || !notify.app_secret || !chatId) {
  console.error('⚠️ feishu_config.json 的 notify 段缺 app_id/app_secret/chat_id，跳过群通知');
  process.exit(0);
}

// ── 工具 ──────────────────────────────────────────────────
function postJson(url, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = Buffer.from(JSON.stringify(body));
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length }, headers || {}),
      timeout: 15000,
    }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(buf) }); }
        catch (e) { resolve({ status: res.statusCode, raw: buf }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.write(data);
    req.end();
  });
}

/** 233.4 → 3:53 */
function clock(sec) {
  if (!sec || sec <= 0) return '';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec - m * 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** 「第 1 条」；没给编号就只说「这条」 */
function label() {
  if (o.index > 0) return `第 ${o.index} 条` + (o.total > 1 ? `（共 ${o.total} 条）` : '');
  return '这条';
}

function buildLinkText() {
  const lines = [`🎬 口播待审核 · ${label()}`];
  if (o.title) lines.push(`📝 ${o.title}`);

  const bits = [];
  if (o.duration > 0) bits.push(`原片 ${clock(o.duration)}`);
  const cut = [];
  if (o.gaps > 0) cut.push(`${o.gaps} 处停顿`);
  if (o.deleted > 0) cut.push(`${o.deleted} 个字`);
  if (cut.length) bits.push(`AI 先切掉了 ${cut.join(' / ')}`);
  if (bits.length) lines.push(`⏱ ${bits.join('｜')}`);

  lines.push('');
  lines.push('👉 点开听一遍：被划掉的字＝会剪掉，灰色的「0.6s」胶囊点一下变绿＝这段留着。');
  lines.push(o.url);
  lines.push('');
  lines.push(`改完回群里说一句「${o.index > 0 ? `第 ${o.index} 条` : '这条'}改好了」，我就按你的改动出片。`);
  if (o.asrOnly) lines.push('⚠️ 本条没匹配到文案逐字稿（仅语音识别）——重说/口误可能漏剪，审核时请格外留意重复说的话');
  return lines.filter((x) => x !== null).join('\n');
}

/**
 * 成片复检通知（2026-11-02）
 * 与初剪通知的区别：这次发的是【成片真实音频】，而且明确告诉用户"还能继续改"——
 * 返工是常态，只读页在返工时等于让她回群里描述"第几分钟那个字错了"。
 */
function buildFinalText() {
  const round = o.round > 0 ? `第 ${o.round} 版` : '成片';
  const lines = [`🎧 ${o.title || '这条'} · ${round}出好了`];
  const bits = [];
  if (o.duration > 0) bits.push(`成片 ${clock(o.duration)}`);
  if (o.sha) bits.push(`版本 ${String(o.sha).slice(0, 8)}`);
  if (bits.length) lines.push(`⏱ ${bits.join('｜')}`);
  lines.push('');
  lines.push('👉 点开听成片（听到的就是最终效果，含背景音乐）：');
  lines.push(o.url);
  lines.push('');
  lines.push('听着没问题就回「发布」；还想改就直接在页面上改，改完点「再改一版」——你改多少版我都接着出。');
  if (o.asrOnly) lines.push('⚠️ 这条当时没匹配到文案逐字稿（仅语音识别剪辑），重说/口误可能仍有漏，复检时请格外留意重复的话。');
  if (o.job) lines.push(`（job: ${o.job}）`);
  return lines.join('\n');
}

function buildDoneText() {
  const lines = [`✅ ${label()}已按你的修改出片`];
  if (o.title) lines.push(`📝 ${o.title}`);
  const bits = [];
  if (o.duration > 0) bits.push(`成片 ${clock(o.duration)}`);
  if (o.keeps > 0) bits.push(`保留 ${o.keeps} 段`);
  if (bits.length) lines.push(`⏱ ${bits.join('｜')}`);
  if (o.removed) lines.push(`✂️ 按你的改动：${o.removed}`);
  lines.push('');
  lines.push('剪映里草稿已装好，打开验收后点导出就行。');
  if (o.job) lines.push(`（job: ${o.job}）`);
  return lines.join('\n');
}

// ── 发送 ──────────────────────────────────────────────────
async function send(text) {
  if (o.dryRun) {
    console.log(`[dry-run] → 群 ${chatId}\n${'-'.repeat(40)}\n${text}\n${'-'.repeat(40)}`);
    return;
  }
  const tokRes = await postJson('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    app_id: notify.app_id,
    app_secret: notify.app_secret,
  });
  if (!tokRes.json || tokRes.json.code !== 0) {
    console.error('⚠️ 取 tenant_access_token 失败，跳过群通知: ' + JSON.stringify(tokRes.json || tokRes.raw).slice(0, 300));
    return;
  }
  const r = await postJson(
    'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id',
    { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) },
    { Authorization: 'Bearer ' + tokRes.json.tenant_access_token },
  );
  if (r.json && r.json.code === 0) console.log('✅ 已发群消息: ' + r.json.data.message_id);
  else console.error('⚠️ 群消息发送失败（不阻塞主流程）: ' + JSON.stringify(r.json || r.raw).slice(0, 300));
}

(async () => {
  await send(o.final ? buildFinalText() : (o.done ? buildDoneText() : buildLinkText()));
})().catch((e) => {
  console.error('⚠️ 群通知异常（不阻塞主流程）: ' + e.message);
  process.exit(0);
});
