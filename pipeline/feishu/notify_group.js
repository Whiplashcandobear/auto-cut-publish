#!/usr/bin/env node
/**
 * 文案入库 · 飞书群机器人通知
 *
 * 在 koubo-workflow ⑤「入库飞书」成功并回读校验后调用：
 *   把刚入库的新文案（标题 / 正文预览 / 标签 / record_id）推送到群里，
 *   通知拍摄 / 剪辑 / 发布同学查收。
 *
 * 设计原则：
 *   - 通知失败绝不阻塞主流程（只打 warning，不 exit 1）。
 *   - 凭证（app_id / app_secret / chat_id）全部读 feishu_config.json 的 notify 段。
 *   - notify.enabled = false 时直接静默跳过。
 *
 * 用法:
 *   node notify_group.js --title "<标题>" --script "<完整正文>" --intro "<简介>" --tags "<标签>" --record-id <recXXX> \
 *        [--candidate-titles "<3 条候选，换行分隔>"] [--dry-run]
 */

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');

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

// --help / -h：只打印用法，绝不发消息（2026-11-19 加，防止误触空通知）
if (args.includes('--help') || args.includes('-h')) {
  console.log(`用法:
  node notify_group.js --title "<标题>" --script "<完整正文>" --record-id <recXXX> \\
       [--intro "<简介>"] [--tags "<标签>"] [--candidate-titles "<3 条候选，换行分隔>"] [--dry-run]

说明:
  --title / --script / --record-id 必填，缺任一项不会发消息，直接退出。
  --dry-run 只在本机打印将要发送的内容，不调用飞书接口。`);
  process.exit(0);
}

let title = '', script = '', intro = '', tags = '', recordId = '', candidateTitles = '', dryRun = false;
const unknownArgs = [];
for (let i = 0; i < args.length; i++) {
  switch (args[i]) {
    case '--title': title = args[++i] || ''; break;
    case '--script': script = args[++i] || ''; break;
    case '--intro': intro = args[++i] || ''; break;
    case '--tags': tags = args[++i] || ''; break;
    case '--record-id': recordId = args[++i] || ''; break;
    case '--candidate-titles': candidateTitles = args[++i] || ''; break;
    case '--dry-run': dryRun = true; break;
    default: unknownArgs.push(args[i]); break;
  }
}

// 必填参数校验：缺一项就退出，避免把「（未填）」的空通知发到群里
const missing = [];
if (!title.trim()) missing.push('--title');
if (!script.trim()) missing.push('--script');
if (!recordId.trim()) missing.push('--record-id');
if (missing.length) {
  console.error(`⚠️ 缺少必填参数：${missing.join(' / ')}，已停止，未发送群通知。用 --help 查看用法。`);
  process.exit(0);
}
if (unknownArgs.length) {
  console.error(`⚠️ 忽略未知参数：${unknownArgs.join(' ')}（不影响本次发送）`);
}


const notify = CONFIG.notify || {};
if (!notify.enabled) {
  console.log('· notify.enabled=false，跳过群通知');
  process.exit(0);
}
if (!notify.app_id || !notify.app_secret || !notify.chat_id) {
  console.error('⚠️ feishu_config.json notify 段缺 app_id/app_secret/chat_id，跳过群通知');
  process.exit(0);
}

function postJson(url, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = Buffer.from(JSON.stringify(body));
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, ...headers },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(buf) }); }
        catch (e) { resolve({ status: res.statusCode, raw: buf }); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function preview(s, n = 120) {
  s = (s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

async function main() {
  // 1. 拿 tenant_access_token
  const tok = await postJson('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    app_id: notify.app_id,
    app_secret: notify.app_secret,
  });
  if (tok.json.code !== 0) {
    console.error('⚠️ 取 tenant_access_token 失败，跳过群通知: ' + JSON.stringify(tok.json));
    process.exit(0);
  }
  const token = tok.json.tenant_access_token;

  // 2. 拼消息
  // 2026-11-09：候选标题也一起入库，群里顺带贴出来（剪辑审核页封面候选会优先用这三条）。
  const candLines = String(candidateTitles || '').split(/\n+/).map(s => s.trim()).filter(Boolean);
  const text = [
    '🆕 新文案已入库多维表格',
    '',
    `📝 标题：${title || '（未填）'}`,
    `🏷 标签：${tags || '（未填）'}`,
    candLines.length
      ? `🎯 候选标题（审核页封面用）：\n${candLines.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}`
      : '',
    '📄 正文预览：',
    preview(script, 150),
    '',
    recordId ? `🔖 记录 ID：${recordId}` : '',
    '👉 请拍摄/剪辑同学查收，去多维表格对稿。',
  ].filter(Boolean).join('\n');

  if (dryRun) {
    console.log('[dry-run] 将发送到群 ' + notify.chat_id + ':\n' + text);
    console.log('\n---\n[dry-run] 第二条（完整逐字稿，供复制）:\n📋 完整逐字稿（长按复制）\n\n' + script);
    return;
  }

  // 3. 发消息 · 第一条：摘要通知
  const r = await postJson(
    `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id`,
    {
      receive_id: notify.chat_id,
      msg_type: 'text',
      content: JSON.stringify({ text }),
    },
    { Authorization: 'Bearer ' + token },
  );
  if (r.json && r.json.code === 0) {
    console.log('✅ 已发群通知（摘要）: ' + r.json.data.message_id);
  } else {
    console.error('⚠️ 群通知发送失败（不阻塞入库）: ' + JSON.stringify(r.json || r.raw).slice(0, 400));
    process.exit(0); // 摘要都没发出去，逐字稿也别发了
  }

  // 4. 发消息 · 第二条：完整逐字稿，方便群成员长按复制
  const fullText = '📋 完整逐字稿（长按复制）\n\n' + (script || '');
  const r2 = await postJson(
    `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id`,
    {
      receive_id: notify.chat_id,
      msg_type: 'text',
      content: JSON.stringify({ text: fullText }),
    },
    { Authorization: 'Bearer ' + token },
  );
  if (r2.json && r2.json.code === 0) {
    console.log('✅ 已发群通知（完整逐字稿）: ' + r2.json.data.message_id);
  } else {
    console.error('⚠️ 完整逐字稿发送失败（不阻塞入库）: ' + JSON.stringify(r2.json || r2.raw).slice(0, 400));
  }
}

main().catch((e) => {
  console.error('⚠️ 群通知异常（不阻塞入库）: ' + e.message);
  process.exit(0);
});
