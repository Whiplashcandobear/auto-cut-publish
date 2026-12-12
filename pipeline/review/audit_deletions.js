#!/usr/bin/env node
/**
 * 删除合理性审查（2026-11-01）——手机端误删兜底
 *
 * 背景（「自己踩」案）：用户在手机上刷选删除「己踩」(148.47-148.75, 0.28s)，
 * 夹在保留词「自|出」中间；细图语音 147.36-149.21 无缝跨过切点——真正的重说
 * 一定有「停一下再重来」的重启间隙，这段没有。这是手机端误删，成片剪辑环节
 * 必须抓出来修正（成片质量要高于手机端审核，而不是无条件照搬）。
 *
 * 判定规则（确定性，无需 LLM；全部满足才救回）：
 *   1) 句中断删：删除段两侧邻词都是保留词
 *   2) 删除段只含非 gap 词（gap/停顿删除不参与），时长 ≤1.5s 且被删词 ≤4 个
 *   3) 语音无缝黏连：存在一条细图语音段跨越整个切点并向两侧各延伸 ≥0.05s
 *      （被删语音与保留语音连成一片 = 不是重启出来的重说）
 *   4) 非重说：被删字串不出现在前后各 6 个保留字内（叠词/口误重说合法，不救）
 *
 * 拿不准的句中断删（切点处有停顿 = 可能是真重说）→ 记入 suspicious，
 * 交执行 Agent 在对话里复核，管线不自动改（宁漏勿误）。
 *
 * 用法：
 *   库:   require('./audit_deletions').run({ words, deletedSet, fineSpeechSegments, keeps, duration })
 *   CLI:  node audit_deletions.js <ws>   （读 3_审核/subtitles_final.json 的 keeps + review_state）
 */
'use strict';
const fs = require('fs');
const path = require('path');

const MAX_CUT_DUR = 1.5;    // 句中断删超过此长度视为整段有意删除
const MAX_WORDS = 4;        // 被删词数上限
const GLUE_MARGIN = 0.05;   // 细图语音段须越过切点两侧各此长度
const REPEAT_CTX = 6;       // 重说检测的前后保留字窗口

function run({ words, deletedSet, fineSpeechSegments, keeps, duration }) {
  const W = words || [];
  const del = new Set(deletedSet || []);
  const fine = fineSpeechSegments || [];
  const report = { rescues: [], suspicious: [], all: [], checkedAt: new Date().toISOString() };
  if (!W.length || !keeps || !keeps.length || !fine.length) return report;

  // keeps → cuts
  let cursor = 0;
  const cuts = [];
  for (const k of keeps) {
    if (k.start > cursor + 1e-6) cuts.push({ start: cursor, end: k.start });
    cursor = Math.max(cursor, k.end);
  }
  if (cursor < duration - 1e-6) cuts.push({ start: cursor, end: duration });

  for (const c of cuts) {
    const cutWords = [];
    let hasGap = false;
    W.forEach((w, i) => {
      if (w.isGap || !(w.end > w.start) || !del.has(i)) return;
      if (w.start < c.end && w.end > c.start) cutWords.push({ i, w });
    });
    W.forEach((w, i) => {
      if (w.isGap && del.has(i) && w.start < c.end && w.end > c.start) hasGap = true;
    });
    if (!cutWords.length) continue;                       // 纯 gap 删除段：边界审查（能量层）已管
    const prevKept = (() => {
      for (let i = W.length - 1; i >= 0; i--) {
        const w = W[i];
        if (!w.isGap && w.end <= c.start + 1e-3 && !del.has(i)) return { i, w };
      }
      return null;
    })();
    const nextKept = (() => {
      for (let i = 0; i < W.length; i++) {
        const w = W[i];
        if (!w.isGap && w.start >= c.end - 1e-3 && !del.has(i)) return { i, w };
      }
      return null;
    })();
    if (!prevKept || !nextKept) continue;                 // 非句中（片头/片尾/紧邻大段删除）：有意删除

    const cutDur = c.end - c.start;
    const text = cutWords.map(x => x.w.text || x.w.word || '').join('');
    const prevCtx = (() => {
      const seg = [];
      for (let i = prevKept.i; i >= 0 && seg.length < REPEAT_CTX; i--) {
        const w = W[i];
        if (!w.isGap && !del.has(i)) seg.unshift(w.text || '');
      }
      return seg.join('');
    })();
    const nextCtx = (() => {
      const seg = [];
      for (let i = nextKept.i; i < W.length && seg.length < REPEAT_CTX; i++) {
        const w = W[i];
        if (!w.isGap && !del.has(i)) seg.push(w.text || '');
      }
      return seg.join('');
    })();
    const isRepeat = !!text && (prevCtx.endsWith(text) || prevCtx.includes(text) || nextCtx.startsWith(text) || nextCtx.includes(text));

    // 语音黏连：细图语音段跨越整个切点并向两侧延伸
    const glued = fine.some(f => f.start <= c.start - GLUE_MARGIN && f.end >= c.end + GLUE_MARGIN);
    // 切点处有无停顿（±0.15s 内细图语音是否断开）
    const pauseAtEdge = !fine.some(f => f.start <= c.start - GLUE_MARGIN && f.end >= c.end - GLUE_MARGIN)
      && !fine.some(f => f.start <= c.start + GLUE_MARGIN && f.end >= c.end + GLUE_MARGIN);

    const entry = {
      cut: { start: +c.start.toFixed(3), end: +c.end.toFixed(3), dur: +cutDur.toFixed(3) },
      text,
      wordIdxs: cutWords.map(x => x.i),
      prev: { idx: prevKept.i, text: prevKept.w.text, ctx: prevCtx },
      next: { idx: nextKept.i, text: nextKept.w.text, ctx: nextCtx },
      glued, isRepeat, hasGap,
    };

    const eligible = !hasGap && cutDur <= MAX_CUT_DUR && cutWords.length <= MAX_WORDS;
    if (eligible && glued && !isRepeat) {
      report.rescues.push(Object.assign(entry, {
        reason: `句中断删「${text}」(${cutDur.toFixed(2)}s)：两侧保留词「${prevKept.w.text}|${nextKept.w.text}」、` +
          `细图语音无缝跨切点（非重启重说）、非重复字串 → 判定手机端误删，救回`,
      }));
    } else if (eligible && glued && isRepeat) {
      entry.note = '叠词/重说（删除字串与邻句重复），合法删除，不救';
      report.all.push(entry);
    } else if (eligible) {
      entry.note = glued ? '含被删 gap 或超长，交人工' : '切点处有停顿（可能是真重说），交 Agent/人工复核';
      report.suspicious.push(entry);
    } else {
      entry.note = '长删除段（≥1.5s 或 >4 词），按整段有意删除处理';
      report.all.push(entry);
    }
  }
  return report;
}

if (require.main === module) {
  const ws = process.argv[2] || process.cwd();
  const fin = JSON.parse(fs.readFileSync(path.join(ws, '3_审核', 'subtitles_final.json'), 'utf8'));
  const state = JSON.parse(fs.readFileSync(path.join(ws, '3_审核', 'review_state.json'), 'utf8'));
  const wordsRaw = JSON.parse(fs.readFileSync(path.join(ws, '1_转录', 'subtitles_words.json'), 'utf8'));
  const W = Array.isArray(wordsRaw) ? wordsRaw : wordsRaw.words;
  // 细图语音段：工作区没有现成文件时现场检测
  let fine = [];
  try {
    const { detectSpeechSegments } = require(path.join(__dirname, '..', '..', 'transcribe', 'scripts', 'lib', 'speech_detect.js'));
    const spRaw = JSON.parse(fs.readFileSync(path.join(ws, '3_审核', 'silence_periods.json'), 'utf8'));
    const sp = Array.isArray(spRaw) ? spRaw : (spRaw.periods || []);
    const dur = Math.max(...W.filter(w => !w.isGap).map(w => w.end)) + 1;
    const audioFile = path.join(ws, '1_转录', 'audio.mp3');
    fine = detectSpeechSegments(audioFile, sp, dur).fineSpeechSegments || [];
  } catch (e) {
    console.error('⚠️ 细图语音检测失败：' + e.message);
  }
  const r = run({
    words: W,
    deletedSet: new Set((state.finalSelected || []).map(Number)),
    fineSpeechSegments: fine,
    keeps: fin.keeps || [],
    duration: Math.max(...W.filter(w => !w.isGap).map(w => w.end)) + 1,
  });
  console.log(JSON.stringify(r, null, 1));
}

module.exports = { run };
