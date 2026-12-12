#!/usr/bin/env node
/**
 * state.js —— 工作区状态文件（2026-11-02）
 *
 * 为什么存在：
 *   现在判断"这条视频做到哪一步了"靠 `ls -dt` 猜最新工作区 + 看文件在不在。
 *   同名视频有多条工作区时猜错过（所以才有 WORKSPACE_OVERRIDE 这个后门），
 *   审核回灌也必须由调用方显式传 --ws，传错就渲染错视频。
 *
 *   现在每个工作区落一个 state.json，各阶段读写它：断点续跑有了依据，
 *   幂等重跑也能判断"这一步是不是已经做过了"。
 *
 * 位置：<工作区>/state.json（工作区 = 含 剪口播/ 的那层，不是 剪口播 里面）
 *
 * 用法：
 *   node pipeline/state.js <工作区> show
 *   node pipeline/state.js <工作区> init --title "片名" --video "/path/src.mp4" --render concat
 *   node pipeline/state.js <工作区> set stage=final
 *   node pipeline/state.js <工作区> set review.job_id=abc-123 review.state=pending
 *   node pipeline/state.js <工作区> get stage
 *
 * 约定：
 *   - 写入是原子的（tmp + rename），并发调用不会写坏
 *   - 未知字段照写（前向兼容），但 schema 固定
 *   - 不存任何密钥/token（jobToken 不落这里）
 */

'use strict';

const fs = require('fs');
const path = require('path');

const SCHEMA = 1;

function resolveRoot(p) {
  const abs = path.resolve(p);
  if (fs.existsSync(path.join(abs, '剪口播'))) return abs;         // 工作区
  if (path.basename(abs) === '剪口播') return path.dirname(abs);   // 误传了剪口播
  return abs;
}

function file(root) { return path.join(root, 'state.json'); }

function read(root) {
  try {
    return JSON.parse(fs.readFileSync(file(root), 'utf8'));
  } catch (e) {
    return null;
  }
}

function write(root, obj) {
  obj.schema = SCHEMA;
  obj.updatedAt = new Date().toISOString();
  const tmp = file(root) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file(root));
}

/** 支持 a.b.c 形式的路径赋值 */
function setPath(obj, dotted, value) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function getPath(obj, dotted) {
  return dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function num(v) {
  return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
}

function main() {
  const argv = process.argv.slice(2);
  const root = resolveRoot(argv[0] || '.');
  const cmd = argv[1] || 'show';
  const rest = argv.slice(2);

  if (!fs.existsSync(path.join(root, '剪口播')) && !fs.existsSync(file(root))) {
    console.error(`❌ 不像工作区（既无 剪口播/ 也无 state.json）：${root}`);
    process.exit(1);
  }

  const cur = read(root) || { schema: SCHEMA };

  if (cmd === 'show' || cmd === 'get') {
    if (cmd === 'get') {
      const k = rest[0];
      const v = k ? getPath(cur, k) : cur;
      console.log(typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v));
      return;
    }
    console.log(JSON.stringify(cur, null, 2));
    return;
  }

  if (cmd === 'init') {
    const o = { title: '', video: '', render: '', stage: 'analysis', keepsSource: null, review: {}, publish: {} };
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--title') o.title = rest[++i] || '';
      else if (a === '--video') o.video = rest[++i] || '';
      else if (a === '--render') o.render = rest[++i] || '';
      else if (a === '--stage') o.stage = rest[++i] || 'analysis';
    }
    const merged = Object.assign({}, cur, o, {
      createdAt: cur.createdAt || new Date().toISOString(),
    });
    // 不覆盖已有 review/publish 进度
    if (cur.review && Object.keys(cur.review).length) merged.review = cur.review;
    if (cur.publish && Object.keys(cur.publish).length) merged.publish = cur.publish;
    write(root, merged);
    console.log(`✓ state.json 已初始化：stage=${merged.stage} title=${merged.title || '-'}`);
    return;
  }

  if (cmd === 'set') {
    if (!rest.length) {
      console.error('用法: state.js <工作区> set key=value [key=value ...]');
      process.exit(1);
    }
    for (const pair of rest) {
      const i = pair.indexOf('=');
      if (i < 0) { console.error(`跳过非法参数（需 key=value）：${pair}`); continue; }
      setPath(cur, pair.slice(0, i), num(pair.slice(i + 1)));
    }
    write(root, cur);
    console.log(`✓ 已更新：${rest.join(' ')}`);
    return;
  }

  // stage 快捷方式：node state.js <ws> stage final
  if (cmd === 'stage') {
    cur.stage = rest[0] || cur.stage;
    write(root, cur);
    console.log(`✓ stage=${cur.stage}`);
    return;
  }

  console.error(`未知子命令：${cmd}（show|init|set|get|stage）`);
  process.exit(1);
}

main();
