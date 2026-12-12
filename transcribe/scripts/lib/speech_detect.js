/**
 * 实测语音段检测（自适应阈值）—— export 与 build_review_bundle 共用
 *
 * 固定阈值不可行：视频底噪差异很大（实测 5413 底噪高于 -38dB，全程被判为语音；
 * 5404 底噪低，-38dB 才能抓到 -33dB 的弱语音）。自适应策略：跑多个候选阈值，
 * 选「静音总量与 silence_periods 最接近」的那个——silence_periods 是管线对
 * 大静音的既有判断，实测图应与它在大结构上一致、在细节上更精。
 */
'use strict';
const { execSync } = require('child_process');

function parseSilences(output) {
  const sil = []; let cur = null;
  for (const line of output.split('\n')) {
    const m = line.match(/silence_(start|end): ([0-9.]+)/);
    if (!m) continue;
    if (m[1] === 'start') cur = parseFloat(m[2]);
    else if (cur !== null) { sil.push([cur, parseFloat(m[2])]); cur = null; }
  }
  return sil;
}

function inverseSpeech(silences, duration) {
  const speech = []; let prev = 0;
  for (const [s, e] of silences) {
    if (s > prev + 0.02) speech.push({ start: prev, end: s });
    prev = Math.max(prev, e);
  }
  if (duration > prev + 0.02) speech.push({ start: prev, end: duration });
  return speech;
}

/**
 * @returns {{threshold:number, speechSegments:{start:number,end:number}[]} | null}
 */
function detectSpeechSegments(audioPath, silencePeriods, duration) {
  if (!audioPath) return null;
  try { require('fs').accessSync(audioPath); } catch (e) { return null; }
  const refTotal = (silencePeriods || []).reduce((a, s) => a + Math.max(0, s.end - s.start), 0);
  let best = null, finest = null;
  for (const th of [-30, -32, -35, -38]) {
    try {
      const out = execSync(
        `ffmpeg -hide_banner -i "${audioPath}" -af silencedetect=noise=${th}dB:d=0.12 -f null - 2>&1`,
        { encoding: 'utf8', timeout: 180000 });
      const silences = parseSilences(out);
      const total = silences.reduce((a, [s, e]) => a + (e - s), 0);
      const score = Math.abs(total - refTotal);
      if (!best || score < best.score) best = { threshold: th, silences, score };
      // 细图阈值（2026-11-01 定稿）：静音占比 ≥8%（地图仍有结构）且不高于自适应
      // 阈值的里，取最低（最灵敏）的——比自适应灵敏一到两档，能看见 -32~-38dB 的
      // 软起音；又不至于低到把气息全判成语音导致「连续语音无起点」而失明。
      // 实测 5413 各阈值静音占比：-30:22.8% / -32:19.8% / -35:12.2% / -38:1.0%
      // → 自适应 -32，细图取 -35 ✓（15% 门槛会误杀 -35；选「最接近自适应」会取到 -30 比自适应还迟钝）。
      if (total >= duration * 0.08 && th <= best.threshold) {   // 静音占比 ≥8%（此前误写成语音占比，恒真）
        if (!finest || th < finest.threshold) finest = { threshold: th, silences };
      }
    } catch (e) { /* 该阈值跑失败，跳过 */ }
  }
  if (!best) return null;
  return {
    threshold: best.threshold,
    speechSegments: inverseSpeech(best.silences, duration),
    fineThreshold: finest ? finest.threshold : null,
    fineSpeechSegments: finest ? inverseSpeech(finest.silences, duration) : null,
  };
}

module.exports = { detectSpeechSegments };
