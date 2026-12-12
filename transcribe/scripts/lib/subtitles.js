'use strict';
/**
 * 字幕导出（链式：基于「用户在审核页调整后的最终保留词」）
 *
 * 解决老问题：模式B一直从「原始ASR转录」独立重跑，导致——
 *   1. 用户已在模式A页面删掉的口误/填充词，字幕里又原样出现；
 *   2. 字幕跟剪完的成片时间线对不上。
 *
 * 本模块把「用户调整结果」当成字幕生产的唯一输入：
 *   - 用 finalSelected（用户最终删除词 idx 集）在 reviewWords 上重建「保留词」；
 *   - 按存活静音段(gap)分句 → 用 断行prompt.md 的确定性启发式断行（≤16 字/行）；
 *   - 按 finalKeeps（成片保留段）把原时间线压缩映射到剪完的时间线，出 SRT。
 *
 * 服务端（/api/subtitles）只调用 buildSubtitleContent 计算内容，在临时目录打包成 zip 后
 * 直接作为下载响应流给浏览器，落盘到用户浏览器选择的下载目录；不在审核目录写文件。
 */

const path = require('path');
const fs = require('fs');
const { computeFinalKeeps } = require('./compute_keeps');

// 标点（断行规则：删除所有中英文标点）
const PUNCT = /[，。、！？；：,.!?;:…\s]+/g;

function stripPunct(s) { return s.replace(PUNCT, ''); }

/**
 * 把 AI 返回的【全量】字幕行按页面行对齐到词级，双重校验：
 *   1) 每个 AI 行只能落在单个页面行内（不得跨行合并/拼接）——页面行边界必须保留；
 *   2) 所有页面行的词必须被完整消费（不得改字/漏词/多词）。
 * 任一不满足返回 null（调用方整体回退确定性断行）。
 * @param {{words:object[]}[]} rows 页面行（每行含保留词，含原始时间戳）
 * @param {string[]} aiLines AI 输出的最终字幕行（flat，按内容顺序）
 * @returns {Array<Array<{text:string,words:object[]}>>|null} 与 rows 平行：每行 = 该页面行的子行数组
 */
function alignAiAll(rows, aiLines) {
  const lines = (aiLines || []).filter(l => stripPunct(l).length > 0);
  const out = [];
  let li = 0;
  for (const row of rows) {
    const rowWords = row.words;
    const rowLines = [];
    let wi = 0;
    while (wi < rowWords.length) {
      if (li >= lines.length) return null; // AI 输出行不够覆盖
      const target = stripPunct(lines[li]);
      let acc = '', ws = [];
      while (wi < rowWords.length && acc !== target) {
        const seg = stripPunct(rowWords[wi].text);
        if (seg.length === 0) { wi++; continue; }
        if (acc.length + seg.length > target.length) return null; // 词界与 AI 断点不一致
        acc += seg; ws.push(rowWords[wi]); wi++;
      }
      if (acc !== target || !ws.length) return null; // 该行与页面行文本不吻合
      rowLines.push({ text: ws.map(x => x.text).join(''), words: ws });
      li++;
    }
    out.push(rowLines);
  }
  if (li !== lines.length) return null; // AI 输出行多了（或文本被改动）
  return out;
}

/**
 * 重建「用户调整后的保留内容」：按存活静音段(gap)切成若干句段。
 * @param {{text:string,start:number,end:number,isGap?:boolean}[]} reviewWords data.json 的 words
 * @param {Set<number>} deletedIdx 用户最终删除的元素 idx（词或 gap）
 * @returns {Array<{text:string,start:number,end:number}[]>} 句段数组（每段=连续保留词）
 */
function reconstruct(reviewWords, deletedIdx) {
  const segments = [];
  let cur = [];
  for (let i = 0; i < reviewWords.length; i++) {
    const w = reviewWords[i];
    if (w.isGap) {
      // 存活 gap = 句子边界；被删 gap = 合并两侧
      if (!deletedIdx.has(i) && cur.length) { segments.push(cur); cur = []; }
    } else if (!deletedIdx.has(i)) {
      cur.push({ text: w.text, start: w.start, end: w.end });
    }
  }
  if (cur.length) segments.push(cur);
  return segments;
}

// 从句/连词起始词：断行时优先在这些词之前断（对齐 断行prompt.md 断点优先级 2/3/4）
const CLAUSE_START = new Set([
  '总', '就', '也', '都', '还', '又', '才', '便', '却', '再', '更', '只', '刚', '不',
  '但', '而', '并', '且', '所', '因', '真', '很', '挺', '蛮',
  '其实', '但是', '所以', '因为', '然后', '而且', '不过', '然而', '因此', '另外',
  '接着', '于是', '首先', '最后', '还有', '或者', '只是', '可是', '反而', '甚至',
  '尤其', '无论', '虽然', '尽管', '如果', '只要', '只有', '既', '连', '每',
]);

// 不可拆的常用复合词（双字）：禁止在这两个字之间断行，避免"不/管"、"那/些"、"经/营"这类拆分
const PROTECT = new Set([
  '不管', '那些', '这些', '经营', '知道', '可以', '还是', '一起', '已经',
  '因为', '如果', '虽然', '尽管', '只要', '只有', '无论', '但是', '所以',
  '然后', '而且', '其实', '另外', '不过', '然而', '因此', '或者', '只是',
  '可是', '反而', '甚至', '尤其', '接着', '于是', '首先', '最后', '还有',
  '一共', '一些', '一样', '一直', '一定', '一点', '一个', '一天', '一下',
  '不要', '不会', '不是', '不用', '不能', '不知', '不如', '再说',
  '回去', '过来', '起来', '下去', '别人', '大家', '自己', '他们', '我们',
  '你们', '现在', '今天', '明天', '昨天', '时候', '地方', '东西', '什么',
  '怎么', '为什么', '已经', '非常', '特别', '真的', '确实', '其实', '就是',
]);

/**
 * 把一段连续保留词断成字幕行（确定性启发式，对齐 断行prompt.md）。
 *
 * 规则：
 *  - 总长 ≤ maxLen(16) 的单行不拆（能单行完整就不拆）；
 *  - 超过 16 字的"长行"按每行平均约 9 字均分（尽量均分，不贪 16），
 *    断点窗口内优先在从句/连词起始词前断；
 *  - 不在"的/地/得"前断、行尾不落"的/地/得"（偏正短语/的字结构不拆）；
 *  - 最后一行过短（<4 字）自动并入前一行。
 *
 * 页面行（审核页真实渲染行）不变的前提：整行 ≤16 保持一行；长行只在行内拆分，绝不跨行。
 */
function breakSegment(words, maxLen) {
  maxLen = maxLen || 16;
  const lens = words.map(w => stripPunct(w.text).length);
  const total = lens.reduce((a, b) => a + b, 0);
  if (total <= maxLen) return [{ text: words.map(x => x.text).join(''), words: words.slice() }];

  // 均分行数：每行平均约 9 字；同时保证每行 ≤ maxLen
  let N = Math.max(2, Math.round(total / 9));
  while (N * maxLen < total) N++;

  const lines = [];
  let start = 0;
  let consumed = 0;
  for (let k = 1; k < N; k++) {
    const idealLocal = total * k / N - consumed;
    const lo = Math.max(start + 1, start + Math.floor(idealLocal) - 4);
    const hi = Math.min(words.length, start + Math.ceil(idealLocal) + 4);
    let best = -1, bestScore = -Infinity;
    for (let p = lo; p <= hi; p++) {
      const rowLen = lens.slice(start, p).reduce((a, b) => a + b, 0);
      if (rowLen < 4 || rowLen > maxLen) continue;
      if (p < words.length && /^[的地得]/.test(words[p].text)) continue;  // 不在"的地得"前断
      if (p > start && PROTECT.has(words[p - 1].text + words[p].text)) continue; // 不拆复合词
      let sc = -Math.abs(rowLen - idealLocal);
      if (p < words.length && CLAUSE_START.has(words[p].text)) sc += 8;   // 从句/连词前优先
      if (/^[的地得]$/.test(words[p - 1].text)) sc -= 8;                  // 行尾落"的地得"扣分
      if (sc > bestScore) { bestScore = sc; best = p; }
    }
    if (best < 0) {
      // 窗口内无合法断点：从当前位置往后找第一个合法断点（保证推进）
      for (let p = start + 1; p < words.length; p++) {
        const rowLen = lens.slice(start, p).reduce((a, b) => a + b, 0);
        if (rowLen < 4 || rowLen > maxLen) continue;
        if (p < words.length && /^[的地得]/.test(words[p].text)) continue;
        if (p > start && PROTECT.has(words[p - 1].text + words[p].text)) continue;
        best = p; break;
      }
    }
    if (best < 0) best = Math.min(words.length - 1, start + 1);
    lines.push({ text: words.slice(start, best).map(x => x.text).join(''), words: words.slice(start, best) });
    consumed += lens.slice(start, best).reduce((a, b) => a + b, 0);
    start = best;
    if (words.length - start <= 1) break;
  }
  lines.push({ text: words.slice(start).map(x => x.text).join(''), words: words.slice(start) });

  // 残尾修正：最后一行 <4 字并入前一行（并入后 ≤ maxLen 才并）
  if (lines.length > 1) {
    const last = lines[lines.length - 1];
    const lastLen = last.words.reduce((n, w) => n + stripPunct(w.text).length, 0);
    const prev = lines[lines.length - 2];
    const prevLen = prev.words.reduce((n, w) => n + stripPunct(w.text).length, 0);
    if (lastLen < 4 && prevLen + lastLen <= maxLen) {
      lines[lines.length - 2] = { text: prev.text + last.text, words: prev.words.concat(last.words) };
      lines.pop();
    }
  }
  return lines;
}

/**
 * 原时间线坐标 → 成片时间线坐标（按 finalKeeps 累计偏移）。
 * 保留词时间戳与 FCPXML 的切割算法同源，字幕才能对得上剪完的成片。
 */
function mapToTimeline(keptWords, finalKeeps) {
  const ks = (finalKeeps || []).slice().sort((a, b) => a.start - b.start);
  const out = [];
  let ki = 0;
  let cum = 0;
  for (const w of keptWords) {
    while (ki < ks.length && ks[ki].end <= w.start) {
      cum += ks[ki].end - ks[ki].start;
      ki++;
    }
    if (ki >= ks.length) {
      // 兜底：不落在任何保留段（理论不会发生）
      out.push({ text: w.text, start: cum + Math.max(0, w.start), end: cum + Math.max(0, w.end) });
      continue;
    }
    const seg = ks[ki];
    const off = w.start - seg.start;
    out.push({
      text: w.text,
      start: cum + Math.max(0, off),
      end: cum + Math.max(0, w.end - seg.start),
    });
  }
  return out;
}

// SRT 时间戳 HH:MM:SS,mmm
function fmtTime(sec) {
  let ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000); ms %= 3600000;
  const m = Math.floor(ms / 60000);   ms %= 60000;
  const s = Math.floor(ms / 1000);    ms %= 1000;
  const p2 = n => String(n).padStart(2, '0');
  const p3 = n => String(n).padStart(3, '0');
  return `${p2(h)}:${p2(m)}:${p2(s)},${p3(ms)}`;
}

function buildSrt(segments, finalKeeps) {
  const blocks = [];
  let idx = 1;
  for (const seg of segments) {
    const mapped = mapToTimeline(seg, finalKeeps);
    for (const line of breakSegment(mapped, 16)) {
      const ws = line.words;
      if (!ws.length) continue;
      const st = ws[0].start;
      const en = ws[ws.length - 1].end;
      blocks.push(`${idx}\n${fmtTime(st)} --> ${fmtTime(en)}\n${line.text}\n`);
      idx++;
    }
  }
  return blocks.join('\n');
}

/**
 * AI 模式 B 输出行 → 保留词序列的词级全局对齐（SRT 时间线用）。
 * 每行在 keptWords（按内容顺序）上做贪心精确匹配；失败的行按【字数】近似消费
 * 对应数量的词（时间线大致准确，文本以 AI 行为准），保证后续行不错位。
 * @param {string[]} lines AI 模式 B 输出（含 "" 空行）
 * @param {{text:string,start:number,end:number}[]} keptWords 保留词（含时间戳，按内容顺序）
 * @returns {Array<{text:string,ws:object[]}|null>} 每行：{text, ws:词数组}；空行/无词可对 → null
 */
function alignToWords(lines, keptWords) {
  const nw = keptWords.map(w => stripPunct(w.text));
  const out = [];
  let wi = 0;
  for (const line of lines) {
    const target = stripPunct(line);
    if (!target) { out.push(null); continue; } // 空行/空串
    let start = wi, acc = '';
    while (wi < nw.length && acc.length < target.length) { acc += nw[wi]; wi++; }
    if (acc === target) { out.push({ text: line, ws: keptWords.slice(start, wi) }); continue; }
    // 精确匹配失败：前后 ±2 词滑动重试（改字/漏字导致边界错位）
    let found = -1, k2 = -1;
    for (let j = Math.max(0, start - 2); j <= Math.min(nw.length - 1, start + 2); j++) {
      let a = '', k = j;
      while (k < nw.length && a.length < target.length) { a += nw[k]; k++; }
      if (a === target) { found = j; k2 = k; break; }
    }
    if (found >= 0) { out.push({ text: line, ws: keptWords.slice(found, k2) }); wi = k2; continue; }
    // 仍失败：按字数近似消费（时间线大致准确），并标记近似
    const approx = keptWords.slice(start, Math.min(keptWords.length, start + Math.max(1, Math.round(target.length / 2))));
    out.push(approx.length ? { text: line, ws: approx, approx: true } : null);
    wi = Math.min(keptWords.length, start + Math.max(1, Math.round(target.length / 2)));
  }
  return out;
}

/**
 * 用 AI 模式 B 输出行生成 SRT（时间戳来自词级全局对齐 → 成片时间线）。
 */
function buildSrtFromModeB(lines, keptWords, finalKeeps) {
  const aligned = alignToWords(lines, keptWords);
  const blocks = [];
  let idx = 1;
  for (const a of aligned) {
    if (!a || !a.ws || !a.ws.length) continue;
    const mapped = mapToTimeline(a.ws, finalKeeps);
    const st = mapped[0].start;
    const en = mapped[mapped.length - 1].end;
    blocks.push(`${idx}\n${fmtTime(st)} --> ${fmtTime(en)}\n${a.text}`);
    idx++;
  }
  return blocks.join('\n\n') + '\n';
}

/**
 * 只计算字幕内容（不写盘）。服务端用它生成 zip 直接作为下载响应，不落盘到审核目录。
 *
 * 行结构来源（重要）：
 *   - 有 lineGroups（审核页真实渲染行，段落→行→词idx）：字幕分行 = 页面行，
 *     每行过滤删除词；仅当该行超过 16 字时再按词界拆成 ≤16 字——绝不跨页面行。
 *   - 无 lineGroups（CLI/调试/旧前端兜底）：按存活静音段分句 + 16 字断行。
 *
 * @param {object} o
 * @param {object[]} o.reviewWords     data.json 的 words
 * @param {number[]} o.finalSelected   用户最终删除 idx（词或 gap）
 * @param {Array}   o.deleteList       删除段（秒区间，供 finalKeeps 同源切割）
 * @param {Array}   o.silencePeriods   静音段
 * @param {number}  o.duration         视频总时长（秒）
 * @param {object}  [o.cutOpts]        切割参数
 * @param {Array}   [o.lineGroups]     页面真实渲染行：[[ [idx..], [idx..] ], ...]（段落→行→词idx）
 * @param {string[]} [o.aiLines]        AI 输出的【全量】最终字幕行（flat，按内容顺序；经 alignAiAll 双重校验）
 * @param {object}  [o.corrections]    词 idx → 更正文本（''=不显示）；只改文本，时间戳不变
 * @param {string[]} [o.modeBLines]     AI 模式 B 输出行（含 "" 空行）：md/txt 直接用，SRT 词级全局对齐；
 *                                    无页面行边界约束（模式 B 原文规则断行）
 * @returns {{mdText:string,txtText:string,srtText:string,lineCount:number,segments:number,keptWords:number}}
 */
function buildSubtitleContent({ reviewWords, finalSelected, deleteList, silencePeriods, duration, cutOpts, lineGroups, aiLines, corrections, modeBLines }) {
  const deletedIdx = new Set(finalSelected || []);
  // 更正文本：只替换导出文本，start/end 时间戳原样保留 → 音频与文本对应关系不变
  const corr = (corrections && typeof corrections === 'object') ? corrections : {};
  const effWords = reviewWords.map((w, i) => (corr[i] !== undefined ? Object.assign({}, w, { text: corr[i] }) : w));
  const finalKeeps = computeFinalKeeps(deleteList || [], silencePeriods || [], duration || 0, cutOpts);

  let mdText, txtText, srtText, lineCount = 0, segments = 0, keptWords = 0;

  // ── AI 模式 B 优先：md/txt 直接用 AI 输出行；SRT 词级全局对齐（无页面行约束）──
  if (Array.isArray(modeBLines) && modeBLines.length) {
    const kept = effWords.filter((w, i) => !w.isGap && !deletedIdx.has(i));
    keptWords = kept.length;
    const nonEmpty = modeBLines.filter(l => String(l).trim().length > 0);
    mdText = modeBLines.join('\n') + '\n';
    txtText = nonEmpty.join('\n') + '\n';
    srtText = buildSrtFromModeB(modeBLines, kept, finalKeeps);
    lineCount = nonEmpty.length;
    segments = nonEmpty.length;
    return { mdText, txtText, srtText, lineCount, segments, keptWords };
  }

  const pageLines = Array.isArray(lineGroups) && lineGroups.length > 0;

  if (pageLines) {
    // ── 页面行优先：字幕分行以审核页此刻真实渲染出的行为基底 ──
    // 删除词不参与文本，但它在页面上占位会影响换行，所以行结构以页面为准（前端测量 DOM 得来）。
    // AI 全量断行结果（aiLines）经 alignAiAll 双重校验（不跨页面行 + 文本一字不差）通过才用，
    // 否则逐行回退确定性断行。
    const paraRowsArr = []; // 段落 → 行 → { words, firstIdx }
    lineGroups.forEach(paraRows => {
      const pr = [];
      (paraRows || []).forEach(rowIdx => {
        const words = [];
        let firstIdx = -1;
        (rowIdx || []).forEach(i => {
          const w = effWords[i];
          if (w && !w.isGap && !deletedIdx.has(i)) { if (firstIdx < 0) firstIdx = i; words.push(w); }
        });
        if (words.length) pr.push({ words, firstIdx });
      });
      paraRowsArr.push(pr);
    });
    const flatRows = paraRowsArr.reduce((a, p) => a.concat(p), []);
    let aligned = null;
    if (Array.isArray(aiLines) && aiLines.length) aligned = alignAiAll(flatRows, aiLines);

    const paraTexts = [];
    const txtAll = [];
    const srtBlocks = [];
    let srtIdx = 1;
    let ri = 0;
    paraRowsArr.forEach(paraRows => {
      const paraLines = [];
      paraRows.forEach(row => {
        const { words } = row;
        segments++;
        keptWords += words.length;
        // AI 行（已对齐词级，原始时间戳）→ 映射到成片时间线；校验不过则确定性均分
        let lines = null;
        if (aligned) {
          lines = aligned[ri].map(l => ({ text: l.text, words: mapToTimeline(l.words, finalKeeps) }));
        }
        if (!lines || !lines.length) lines = breakSegment(mapToTimeline(words, finalKeeps), 16);
        ri++;
        lines.forEach(line => {
          paraLines.push(line.text);
          txtAll.push(line.text);
          const ws = line.words;
          if (ws.length) {
            srtBlocks.push(`${srtIdx}\n${fmtTime(ws[0].start)} --> ${fmtTime(ws[ws.length - 1].end)}\n${line.text}`);
            srtIdx++;
          }
        });
      });
      if (paraLines.length) paraTexts.push(paraLines.join('\n'));
    });
    mdText = paraTexts.join('\n\n') + '\n';
    txtText = txtAll.join('\n') + '\n';
    srtText = srtBlocks.join('\n\n') + '\n';
    lineCount = txtAll.length;
  } else {
    // ── 兜底：无页面行信息（CLI/调试），按存活静音段分句 ──
    const segs = reconstruct(effWords, deletedIdx);
    segments = segs.length;
    const mdLines = [];
    const txtLines = [];
    segs.forEach((seg, si) => {
      if (si > 0) mdLines.push('');
      for (const line of breakSegment(seg, 16)) { mdLines.push(line.text); txtLines.push(line.text); }
    });
    mdText = mdLines.join('\n') + '\n';
    txtText = txtLines.join('\n') + '\n';
    srtText = buildSrt(segs, finalKeeps);
    lineCount = mdLines.filter(x => x !== '').length;
    keptWords = segs.reduce((n, s) => n + s.length, 0);
  }

  return { mdText, txtText, srtText, lineCount, segments, keptWords };
}

/**
 * 生成三份字幕产物并写盘（CLI/调试用；服务端不再调用，改用 buildSubtitleContent + zip 直传下载）。
 * @param {object} o  同 buildSubtitleContent，另加 baseName / outDir
 */
function buildSubtitleFiles({ reviewWords, finalSelected, deleteList, silencePeriods, duration, cutOpts, baseName, outDir }) {
  const dir = outDir || process.cwd();
  fs.mkdirSync(dir, { recursive: true });
  const c = buildSubtitleContent({ reviewWords, finalSelected, deleteList, silencePeriods, duration, cutOpts });
  const bname = baseName || 'video';
  const mdPath = path.join(dir, 'subtitles_formatted.md');
  const txtPath = path.join(dir, 'final_text.txt');
  const srtPath = path.join(dir, bname + '_subtitles.srt');

  fs.writeFileSync(mdPath, c.mdText);
  fs.writeFileSync(txtPath, c.txtText);
  fs.writeFileSync(srtPath, c.srtText);

  return { mdPath, txtPath, srtPath, ...c };
}

module.exports = { buildSubtitleContent, buildSubtitleFiles, reconstruct, breakSegment, mapToTimeline, alignAiAll, alignToWords, buildSrtFromModeB };
