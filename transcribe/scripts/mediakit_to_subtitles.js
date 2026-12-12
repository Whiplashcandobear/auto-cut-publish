#!/usr/bin/env node
/**
 * 把 MediaKit asr-subtitles 的短语级结果转换为下游依赖的 subtitles_words.json（词级 + gap）
 *
 * 用法: node mediakit_to_subtitles.js <asr_result.json> [输出目录]
 * 输出: <输出目录>/subtitles_words.json
 *
 * 转换规则（与 generate_subtitles.js 对齐）:
 *   - 每个字幕片段按 Unicode 码点拆成单个字符，段内时长均摊到每个字（近似词级时间）
 *   - 片段间真实静音 ≥0.2s 时插入 gap 标记（isGap），阈值与 gen_analysis.js 一致
 *   - 输出结构与火山引擎路径完全相同，Mode A / Mode B 的下游脚本无需区分后端
 *
 * 已知局限: MediaKit 只给短语级时间戳，无逐字边界；字级时间为段内均摊的近似值。
 *           波形审核与 FCPXML 导出以片段级时间为准，精确到秒级，不做逐字对齐。
 */

const fs = require('fs');
const path = require('path');

const resultFile = process.argv[2];
const outDir = process.argv[3] || '.';

if (!resultFile || !fs.existsSync(resultFile)) {
  console.error('❌ 用法: node mediakit_to_subtitles.js <asr_result.json> [输出目录]');
  process.exit(1);
}

const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));

if (result.status !== 'completed' || !Array.isArray(result.subtitles)) {
  console.error('❌ asr_result.json 不是完成的 MediaKit ASR 结果（缺 status=completed 或 subtitles）');
  process.exit(1);
}

const segments = result.subtitles;

// ── 1. 每段拆字，时长均摊 ────────────────────────────────────
const allWords = [];
for (const seg of segments) {
  const text = String(seg.subtitle_text || '').replace(/\s+/g, ' ').trim();
  const s = Number(seg.start_time || 0);
  const e = Number(seg.end_time || 0);
  if (!text || !(e > s)) continue;
  const chars = [...text]; // 按码点拆，中文每字一个
  const dur = e - s;
  for (let i = 0; i < chars.length; i++) {
    allWords.push({
      text: chars[i],
      start: s + (dur * i) / chars.length,
      end: s + (dur * (i + 1)) / chars.length,
    });
  }
}

console.log('原始片段数:', segments.length);
console.log('拆分字数:', allWords.length);

// ── 2. 插入 gap（≥0.2s），与 generate_subtitles.js / gen_analysis.js 阈值一致 ──
const wordsWithGaps = [];
let lastEnd = 0;
for (const w of allWords) {
  const gapDuration = w.start - lastEnd;
  if (gapDuration >= 0.2) {
    wordsWithGaps.push({
      text: '',
      start: Math.round(lastEnd * 100) / 100,
      end: Math.round(w.start * 100) / 100,
      isGap: true,
    });
  }
  wordsWithGaps.push({
    text: w.text,
    start: w.start,
    end: w.end,
    isGap: false,
  });
  lastEnd = w.end;
}

const gaps = wordsWithGaps.filter(w => w.isGap);
console.log('总元素数:', wordsWithGaps.length);
console.log('空白段数:', gaps.length);

fs.writeFileSync(path.join(outDir, 'subtitles_words.json'), JSON.stringify(wordsWithGaps, null, 2));
console.log(`✅ 已保存 ${path.join(outDir, 'subtitles_words.json')}`);
