#!/usr/bin/env node
/**
 * 边界审查生成器（Agent 兜底的第 1 步：脚本筛 + 切料）
 *
 * 背景：能量算法（compute_keeps 1.5/1.8）能修「实测语音图上可见」的边界偏差，
 * 但有一类它原理上不可见——ASR 吞掉的软起音/软重试音（如「操」字软重试），
 * 在能量上与前一字的尾音、气息完全融合（实测 -38dB 下连续语音无分界）。
 * 这类场景交给 Agent 听审兜底。
 *
 * 用法：
 *   CLI:  node gen_boundary_audit.js <ws>              （删除集取自既有 bundle）
 *   模块: require(...).run(ws, deletedIdxArr) → {cases, outDir}
 *
 * 流程（配合 build_review_bundle）：
 *   1. 本脚本：按删除集算出 cuts，对每个 cut 做局部多阈值细检测，
 *      命中风险特征（吞词碎片/起音提前/尾音残留）的切出音频片段 + 数据档案
 *      → 2_分析/边界审查/{manifest.json, AGENT任务.md, case_NN.mp3}
 *   2. Agent（SKILL.md 第 2 步第 7 条）：逐案听审/转录验证 → 写 decisions.json
 *   3. build_review_bundle：decisions 并入 initial.edgeOverrides → 随审核包下发
 *
 * 幂等：manifest.json + decisions.json 均存在 → 直接退出。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const ComputeKeeps = require('./lib/compute_keeps.js');
const { detectSpeechSegments } = require('./lib/speech_detect.js');

function die(msg) { console.error('❌ ' + msg); process.exit(1); }
function sh(cmd) { return execSync(cmd, { encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] }); }

const FINE_THS = [-30, -35, -40, -45];

/** 全曲 silences → 语音段 */
function detectSpeechAt(audioFile, th, dur) {
  const out = sh(`ffmpeg -hide_banner -i "${audioFile}" -af silencedetect=noise=${th}dB:d=0.05 -f null - 2>&1`);
  const sil = []; let cur = null;
  for (const line of out.split('\n')) {
    const m = line.match(/silence_(start|end): ([0-9.]+)/); if (!m) continue;
    if (m[1] === 'start') cur = parseFloat(m[2]);
    else if (cur !== null) { sil.push([cur, parseFloat(m[2])]); cur = null; }
  }
  const segs = []; let prev = 0;
  for (const [s, e] of sil) { if (s > prev + 0.02) segs.push({ start: prev, end: s }); prev = Math.max(prev, e); }
  if (dur > prev + 0.02) segs.push({ start: prev, end: dur });
  return segs;
}

/** 从既有 bundle 读删除集（Agent 句中决策已并入） */
function loadDeletedIdx(ws) {
  const set = new Set();
  const bundleRoot = path.join(ws, '3_审核', 'bundle');
  if (!fs.existsSync(bundleRoot)) return set;
  for (const d of fs.readdirSync(bundleRoot).sort().reverse()) {
    const bj = path.join(bundleRoot, d, 'bundle.json');
    if (fs.existsSync(bj)) {
      const b = JSON.parse(fs.readFileSync(bj, 'utf8'));
      for (const i of (b.initial.deletedWordIdx || [])) set.add(Number(i));
      for (const i of (b.initial.deletedSentenceIdx || [])) set.add(Number(i));
      break;
    }
  }
  return set;
}

/**
 * @param {string} ws 工作区（…/剪口播）
 * @param {number[]} [deletedIdxArr] 删除元素下标（词+整句）；缺省从既有 bundle 读
 * @returns {{cases:object[], outDir:string}}
 */
function run(ws, deletedIdxArr) {
  const wordsFile = path.join(ws, '1_转录', 'subtitles_words.json');
  const spFile = path.join(ws, '3_审核', 'silence_periods.json');
  const audioFile = path.join(ws, '1_转录', 'audio.mp3');
  for (const f of [wordsFile, spFile, audioFile]) if (!fs.existsSync(f)) die('缺 ' + f);

  const OUT_DIR = path.join(ws, '2_分析', '边界审查');
  const manifestFile = path.join(OUT_DIR, 'manifest.json');
  const decisionsFile = path.join(OUT_DIR, 'decisions.json');
  if (fs.existsSync(manifestFile) && fs.existsSync(decisionsFile)) {
    console.log('✅ 边界审查已完成（manifest + decisions 均在），跳过');
    const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    return { cases: m.cases || [], outDir: OUT_DIR };
  }

  const deletedIdx = (deletedIdxArr && deletedIdxArr.length)
    ? new Set(deletedIdxArr.map(Number))
    : loadDeletedIdx(ws);
  if (!deletedIdx.size) die('拿不到删除集（无入参且 3_审核/bundle/*/bundle.json 缺失）——先跑 build_review_bundle');

  const raw = JSON.parse(fs.readFileSync(wordsFile, 'utf8'));
  const W = Array.isArray(raw) ? raw : raw.words;
  const spRaw = JSON.parse(fs.readFileSync(spFile, 'utf8'));
  const spArr = Array.isArray(spRaw) ? spRaw : (spRaw.periods || spRaw.silences || []);
  const dur = Math.max(...W.filter(w => !w.isGap).map(w => w.end)) + 1;

  // 自适应实测语音段（校准用）+ 各细阈值全曲语音图（每阈值只跑一次 ffmpeg）
  const cal = detectSpeechSegments(audioFile, spArr, dur);
  // 阈值有效性过滤（2026-10-31）：底噪高于阈值的视频里，该阈值下「全程语音」，
  // 地图无信息量且产生海量误报（实测 5413 的 -40/-45dB）。只保留静音占比 ≥12% 的阈值。
  const fineMaps = {};
  for (const th of FINE_THS) {
    try {
      const segs = detectSpeechAt(audioFile, th, dur);
      const speechTotal = segs.reduce((a, s) => a + (s.end - s.start), 0);
      if (dur - speechTotal < dur * 0.12) { console.warn(`⚠️ ${th}dB 静音占比 <12%（底噪高于阈值），地图无效，跳过`); continue; }
      fineMaps[th] = segs;
    } catch (e) { console.warn(`⚠️ ${th}dB 检测失败，跳过`); }
  }

  // cuts（与页面/导出同源：删除元素含 gap 连续段 → compute_keeps → 取反）
  const runs = []; let rs = -1, re = -1;
  for (let i = 0; i < W.length; i++) {
    const w = W[i]; const del = deletedIdx.has(i);
    if (del) { if (rs < 0) rs = i; re = i; }
    else if (rs >= 0 && w.isGap) re = i;
    else if (rs >= 0) { runs.push({ start: W[rs].start, end: W[re].end }); rs = re = -1; }
  }
  if (rs >= 0) runs.push({ start: W[rs].start, end: W[re].end });
  const ex = [];
  W.forEach((w, i) => { if (w.isGap && !deletedIdx.has(i)) ex.push({ start: w.start, end: w.end }); });
  const keeps = ComputeKeeps.computeFinalKeeps(runs, spArr, dur, {
    words: W, deletedWordIdx: [...deletedIdx],
    speechSegments: cal ? cal.speechSegments : null,
    padStart: 0.2, padEnd: 0.2, excludedGaps: ex,
  }) || [];
  const cuts = ComputeKeeps.keepsToCuts(keeps, dur);

  // 逐 cut 风险检测（局部多阈值）
  const segsIn = (th, a, b) => (fineMaps[th] || []).filter(s => s.end > a && s.start < b);
  const cases = [];
  for (const c of cuts) {
    const cutWords = W.map((w, i) => ({ w, i })).filter(x => !x.w.isGap && deletedIdx.has(x.i) && x.w.start < c.end && x.w.end > c.start);
    const findings = [];
    for (const th of FINE_THS) {
      if (!fineMaps[th]) continue;
      // a) 吞词碎片：仅纯 gap 删除段有意义——含被删词的段内本来就有语音
      if (cutWords.length === 0) {
        for (const s of segsIn(th, c.start + 0.02, c.end - 0.02)) {
          if (s.start >= c.start && s.end <= c.end && s.end - s.start >= 0.1)
            findings.push({ kind: 'fragment', th, start: +s.start.toFixed(3), end: +s.end.toFixed(3) });
        }
      }
      for (const s of segsIn(th, c.start, c.end)) {                        // b) 起音提前
        if (s.start > c.start + 0.02 && s.start < c.end - 0.05 && s.end > c.end + 0.02)
          findings.push({ kind: 'earlyOnset', th, start: +s.start.toFixed(3), end: +s.end.toFixed(3) });
      }
      for (const s of segsIn(th, c.start - 0.8, c.start + 0.4)) {          // c) 尾音残留
        if (s.start < c.start - 0.05 && s.end > c.start + 0.15)
          findings.push({ kind: 'tailBleed', th, start: +s.start.toFixed(3), end: +Math.min(s.end, c.end).toFixed(3) });
      }
      // d) 保留区尾部疑似吞词碎片（2026-10-31 实测「操」案）：cut 前方 0.5s 内的
      //    语音小岛（≤0.45s），且与前方主语音之间有 ≥0.06s 的微静音分隔——
      //    主转录常把这种软重试音吞掉（ASR 无此词），能量上连着前词尾音，
      //    compute_keeps 不可见 → 播放时多出一个音节。交 Agent 听审定夺。
      if (cutWords.length === 0 || true) {
        for (const s of segsIn(th, c.start - 0.5, c.start)) {
          if (s.end - s.start > 0.45) continue;
          const gapBefore = s.start - Math.max(0, ...(fineMaps[th] || []).filter(x => x.end <= s.start + 0.001).map(x => x.end));
          if (s.start - (c.start - 0.5) > 0.15 && gapBefore >= 0.06)
            findings.push({ kind: 'keepFragment', th, start: +s.start.toFixed(3), end: +s.end.toFixed(3) });
        }
      }
    }
    if (!findings.length) continue;
    const prevText = (() => {
      const i = W.findIndex(w => !w.isGap && w.end > c.start - 0.01);
      const seg = []; for (let k = Math.max(0, i - 8); k < i; k++) if (!W[k].isGap) seg.push(W[k].text); return seg.join('');
    })();
    const nextText = (() => {
      for (let k = 0; k < W.length; k++) {
        if (!W[k].isGap && W[k].start >= c.end - 0.01) {
          const seg = []; for (let m = k; m < Math.min(W.length, k + 8); m++) if (!W[m].isGap) seg.push(W[m].text); return seg.join('');
        }
      }
      return '';
    })();
    cases.push({
      case: cases.length + 1,
      cut: { start: +c.start.toFixed(3), end: +c.end.toFixed(3), center: +((c.start + c.end) / 2).toFixed(3) },
      gapOnly: cutWords.length === 0,
      context: { prevText, nextText },
      findings,
    });
  }

  // e) 保留内容吞没检查（不变量，2026-11-01）：任何保留词的音频被删除段覆盖
  // ≥max(0.1s, 词长 60%) → 数据层事故（保留内容会被跳过不播），最高优先级上报。
  for (const c of cuts) {
    const swallowed = [];
    for (let i = 0; i < W.length; i++) {
      const w = W[i];
      if (w.isGap || deletedIdx.has(i) || !w.text) continue;
      const ov = Math.min(w.end, c.end) - Math.max(w.start, c.start);
      if (ov >= Math.max(0.1, (w.end - w.start) * 0.6)) swallowed.push({ idx: i, text: w.text, start: +w.start.toFixed(2) });
    }
    if (swallowed.length) {
      cases.unshift({
        case: 0,   // 稍后统一重编号
        cut: { start: +c.start.toFixed(3), end: +c.end.toFixed(3), center: +((c.start + c.end) / 2).toFixed(3) },
        gapOnly: false,
        context: { prevText: '', nextText: '' },
        findings: [{ kind: 'keepSwallowed', th: 0, words: swallowed.slice(0, 8) }],
        severity: 'critical',
      });
    }
  }
  cases.sort((a, b) => (b.severity === 'critical') - (a.severity === 'critical'));
  cases.forEach((c, i) => { c.case = i + 1; });

  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (!cases.length) {
    fs.writeFileSync(manifestFile, JSON.stringify({ version: 'none', cases: [], note: '多阈值细检未发现风险边界' }, null, 1));
    console.log('✅ 多阈值细检未发现风险边界（0 case）——无需 Agent 听审');
    return { cases: [], outDir: OUT_DIR };
  }

  // 切片段 + manifest + Agent 任务书
  const manifest = {
    version: new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14),
    audio: audioFile,
    thresholds: FINE_THS,
    adaptiveThreshold: cal ? cal.threshold : null,
    cases: cases.map(c => Object.assign({}, c, { snippet: `case_${String(c.case).padStart(2, '0')}.mp3` })),
  };
  for (const c of manifest.cases) {
    const a = Math.max(0, c.cut.start - 2.5), b = Math.min(dur, c.cut.end + 2.5);
    const snip = path.join(OUT_DIR, c.snippet);
    try { sh(`ffmpeg -y -hide_banner -loglevel error -i "${audioFile}" -ss ${a.toFixed(3)} -t ${(b - a).toFixed(3)} -c copy "${snip}"`); }
    catch (e) { sh(`ffmpeg -y -hide_banner -loglevel error -i "${audioFile}" -ss ${a.toFixed(3)} -t ${(b - a).toFixed(3)} "${snip}"`); }
  }
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 1));

  const taskMd = `# 边界审查任务（Agent 兜底）

脚本在成片删除段里筛出 **${cases.length} 个风险边界**（多阈值细检命中吞词碎片/起音提前/尾音残留）。
这些是能量算法原理上处理不了的（软起音与前一字的尾音在能量上融合），需要你逐案听审。

## 你要做的（每案）

1. 听/验证 \`case_NN.mp3\`（内容 = 删除段 ±2.5s，能听到前一句尾、删除段、后一句头）。
   可用转录后端对片段单独转写（隔离转写常能把整段转录吞掉的软音节显出来）。
2. 结合 \`manifest.json\` 的 findings（哪个阈值、什么位置、什么特征）判断：
   - 片段里**多出一个词/音节**（重说的第一遍、软起音）→ \`action: "extendCut"\`，给出能盖住它的边界
   - 只是气息/口水音，听不出来 → \`action: "none"\`
   - 拿不准 → \`action: "none"\` 并在 reason 标注「待人工」（宁漏勿误）
3. 写 \`decisions.json\`（与 manifest 同目录）：

\`\`\`json
{"version": "<manifest.version>", "decisions": [
  {"case": 1, "action": "extendCut", "start": 139.39, "end": 140.11, "reason": "软起音「操」碎片藏于保留区尾部"},
  {"case": 2, "action": "none", "reason": "气息"}
]}
\`\`\`

约束：
- extendCut 只用于 gap-only 删除段（manifest.gapOnly=true）；含被删词的段边界歧义，交人工
- 边界必须落在实测静音内（manifest 各阈值静音图可查），start 不得早于前一词实际语音的起点
- 改完无需重跑其他步骤，build_review_bundle 会自动把 decisions 并入审核包
`;
  fs.writeFileSync(path.join(OUT_DIR, 'AGENT任务.md'), taskMd);
  console.log(`🎙️ 边界审查：${cuts.length} 个删除段中筛出 ${cases.length} 个风险边界`);
  for (const c of manifest.cases) {
    console.log(`   case_${String(c.case).padStart(2, '0')}  cut ${c.cut.start}~${c.cut.end}  ${c.findings.map(f => f.kind + '@' + f.th + 'dB').join(', ')}  「…${c.context.prevText}｜${c.context.nextText}…」`);
  }
  console.log(`   片段与任务书 → ${OUT_DIR}（Agent 听审后写 decisions.json）`);
  return { cases: manifest.cases, outDir: OUT_DIR };
}

if (require.main === module) {
  const ws = process.argv[2] || process.cwd();
  run(ws);
}

module.exports = { run, loadDeletedIdx };
