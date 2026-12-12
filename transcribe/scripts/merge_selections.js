#!/usr/bin/env node
/**
 * 合并 AI 口误分析结果到 auto_selected.json
 *
 * 用法: node merge_selections.js <sentence_map.json> <speech_errors.json> <auto_selected.json> [subtitles_words.json]
 *
 * speech_errors.json 格式:
 *   旧格式: [2, 3, 11]（句号数组，向后兼容）
 *   新格式: {"delete_sentences": [2, 3], "delete_idx": [22, 23, 45]}
 *
 * 2026-10-23 修复累积残留 bug：旧 auto_selected 里的「删除词」不再无条件保留——
 *   只保留旧文件里的气口（isGap）词，词级删除一律以本次 speech_errors.delete_idx 为准，
 *   这样 Agent 反转删除决策（如「删第一遍改留第二遍」）重跑 merge 后旧删除会被清除。
 *   未传第 4 参数（subtitles_words.json）时保持旧行为（全部保留），兼容其他调用方。
 */

const fs = require('fs');

const mapFile = process.argv[2];
const errorsFile = process.argv[3];
const autoFile = process.argv[4];
const wordsFile = process.argv[5];   // 可选：subtitles_words.json，用于区分气口与删除词

if (!mapFile || !errorsFile || !autoFile) {
  console.error('用法: node merge_selections.js <sentence_map.json> <speech_errors.json> <auto_selected.json> [subtitles_words.json]');
  process.exit(1);
}

const sentenceMap = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
const rawErrors = JSON.parse(fs.readFileSync(errorsFile, 'utf8'));
const autoSelected = JSON.parse(fs.readFileSync(autoFile, 'utf8'));
let words = [];
try { if (wordsFile) words = JSON.parse(fs.readFileSync(wordsFile, 'utf8')); } catch (e) { words = []; }

// 是否气口（静音 gap）：有 words 文件时按 isGap 判定；无 words 文件时视为气口（旧行为）
const isGapIdx = i => !words.length || !words[i] || !!words[i].isGap || i >= words.length;

// 兼容旧格式（纯数组）和新格式（对象）
const deleteSentences = Array.isArray(rawErrors) ? rawErrors : (rawErrors.delete_sentences || []);
const deleteIdx = Array.isArray(rawErrors) ? [] : (rawErrors.delete_idx || []);

// 句号 → idx 展开
const sentenceIdx = [];
for (const sentNum of deleteSentences) {
  if (sentNum < 0 || sentNum >= sentenceMap.length) {
    console.warn('跳过无效句号: ' + sentNum);
    continue;
  }
  const { startIdx, endIdx } = sentenceMap[sentNum];
  for (let i = startIdx; i <= endIdx; i++) {
    sentenceIdx.push(i);
  }
}

// 合并：旧文件仅保留气口（isGap）idx + 句级 idx + 词级 idx → 去重排序
// （删除词以本次 speech_errors 为准，旧删除词可被回退清除）
const baseGaps = autoSelected.filter(i => isGapIdx(i));
const merged = [...new Set([...baseGaps, ...sentenceIdx, ...deleteIdx])].sort((a, b) => a - b);

fs.writeFileSync(autoFile, JSON.stringify(merged, null, 2));

console.log('整句删: ' + deleteSentences.length + ' 句 (' + sentenceIdx.length + ' idx), 词级删: ' + deleteIdx.length + ' idx, 合并后总计: ' + merged.length + ' 个');
