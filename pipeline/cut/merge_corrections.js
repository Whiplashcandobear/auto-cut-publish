#!/usr/bin/env node
/**
 * merge_corrections.js —— 把 Agent 写的错别字更正合并进 script_corrections.json（2026-11-11）
 *
 * 为什么要有这一步：
 *   有文案时 `build_script_corrections.js` 已经按 LCS 自动更正了一批（通常 20~40 处），
 *   但 Agent 在做语义决策时看不到这些、也补不了脚本漏掉的（整词差异、误切分、口音字）。
 *   ASR-only 时脚本产出为空，全靠 Agent 按语义判断。
 *   让 Agent 直接改 `1_转录/script_corrections.json` 容易写坏结构（matched/coverage/fixes
 *   会被覆盖），所以约定：Agent 只写 `2_分析/错别字更正.json`，由本脚本做确定性合并。
 *
 * 用法:
 *   node merge_corrections.js <工作区>/剪口播 [--dry-run]
 *
 * Agent 产物 schema（2_分析/错别字更正.json）：
 *   {"corrections": {"<词下标>": "<正字>"}}      或直接 {"<词下标>": "<正字>"}
 *
 * 规则：
 *   - 下标必须是 words 范围内的整数；正字非空字符串（允许 0 长度 = 清空该字，但需显式写 ""）
 *   - Agent 的条目优先于脚本自动条目（同一个下标后者覆盖前者）
 *   - 保留 script_corrections.json 的其它字段（matched / record_id / coverage / fixes）
 *   - 写回前备份 .bak-<时间戳>；--dry-run 只打印计划
 */
'use strict';

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const ws = args.find(a => !a.startsWith('--'));
const dryRun = args.includes('--dry-run');
if (!ws || !fs.existsSync(ws)) {
  console.error('用法: node merge_corrections.js <工作区>/剪口播 [--dry-run]');
  process.exit(1);
}

const readJSON = (p, fb) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fb; } };
const agentPath = path.join(ws, '2_分析', '错别字更正.json');
const targetPath = path.join(ws, '1_转录', 'script_corrections.json');
const wordsPath = path.join(ws, '1_转录', 'subtitles_words.json');

const words = readJSON(wordsPath, []);
if (!Array.isArray(words) || !words.length) {
  console.error(`❌ 读不到 ${wordsPath}，无法校验词下标`);
  process.exit(1);
}
if (!fs.existsSync(agentPath)) {
  console.log(`· 没有 ${agentPath}（Agent 认为不用补错别字）——跳过合并`);
  process.exit(0);
}
const raw = readJSON(agentPath, null);
if (!raw || typeof raw !== 'object') {
  console.error(`❌ ${agentPath} 不是合法 JSON 对象`);
  process.exit(1);
}
const incoming = raw.corrections && typeof raw.corrections === 'object' ? raw.corrections : raw;

const target = readJSON(targetPath, null) || { matched: false, corrections: {} };
if (!target.corrections || typeof target.corrections !== 'object') target.corrections = {};
const before = Object.keys(target.corrections).length;

let added = 0, replaced = 0, skipped = 0;
const bad = [];
for (const [k, v] of Object.entries(incoming)) {
  const wi = Number(k);
  if (!/^\d{1,6}$/.test(String(k)) || !Number.isInteger(wi) || wi < 0 || wi >= words.length) {
    bad.push(`下标 ${k} 越界/非整数`); skipped++; continue;
  }
  if (typeof v !== 'string' || Array.from(v).length > 40) {
    bad.push(`#${wi} 正字不是字符串或超过 40 字`); skipped++; continue;
  }
  if (Object.prototype.hasOwnProperty.call(target.corrections, String(wi))) replaced++;
  else added++;
  target.corrections[String(wi)] = v;
}

const after = Object.keys(target.corrections).length;
// 幂等：重复跑同一条合并命令，计数不累加（记录「这份文件里 Agent 提供/覆盖了几条」）
target.agentCorrections = added + replaced;
target.mergedAt = new Date().toISOString();

console.log(`📝 合并错别字更正：Agent 提供 ${Object.keys(incoming).length} 条`);
console.log(`   新增 ${added} · 覆盖脚本 ${replaced} · 跳过 ${skipped}｜总数 ${before} → ${after}`);
if (bad.length) {
  console.warn('   ⚠️ 被跳过的条目：');
  bad.slice(0, 8).forEach(x => console.warn('     - ' + x));
  if (bad.length > 8) console.warn(`     … 共 ${bad.length} 条`);
}
if (dryRun) { console.log('(--dry-run：未写盘)'); process.exit(bad.length && added + replaced === 0 ? 1 : 0); }

try {
  if (fs.existsSync(targetPath)) {
    const bak = targetPath.replace(/\.json$/, `.bak-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}.json`);
    fs.copyFileSync(targetPath, bak);
  }
  fs.writeFileSync(targetPath, JSON.stringify(target, null, 2) + '\n');
  console.log(`✅ 已写回 ${targetPath}`);
} catch (e) {
  console.error(`❌ 写回失败：${e.message}`);
  process.exit(1);
}
if (bad.length && added + replaced === 0) process.exit(1);
