/**
 * 切割算法单一来源（前后端共用）
 *
 * 输入「用户选中的删除段」，输出「实际保留片段 finalKeeps」。
 * 中间会做：合并相邻删除段 → 取反得保留段 → 边界向静音吸附 →
 * 保留段内部的长静音二次切割。这套逻辑过去内联在 review_server.js，
 * 现在抽出来让审核页前端也能实时预览到「真正会切到哪一帧」。
 *
 * UMD：Node 用 require('./lib/compute_keeps')，浏览器用 <script> 后读 window.ComputeKeeps。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ComputeKeeps = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 默认阈值（与历史 review_server.js 行为完全一致）
  const DEFAULTS = {
    mergeGap: 0.15,          // 相邻删除段间距 < 此值则合并，吸收词级时间戳天然间隙
    minKeepDur: 0.1,         // 短于此的保留段无意义，丢弃
    lookBack: 0.6,           // 删除点前后多大窗口内寻找静音作为吸附切点
    padFrames: 0.2,          // 吸附余量=0.2s：保留段边界向静音内多留一点（句首尾各约0.2s，
                             // 两句间自然衔接；0=直接切在静音边界，剪太死——2026-10-24 恢复历史值，
                             // 支持 env SILENCE_PAD / opts.padFrames 覆盖）
    edgeMargin: 0.05,        // 保留段边缘此范围内的静音不算「内部静音」
    minInternalSilence: 0.2, // 保留段内部 ≥ 此长度的静音会被二次切掉（换气/未识别停顿）
  };

  // 在 (rawStart, windowEnd] 内找最近的静音终点（最小 end），用于裁保留段开头。
  // words：真实语音段（非 isGap）。若 rawStart→sp.end 之间夹了字，说明这个静音段
  // 隔着语音才到，不能跨字吸附（否则删一个静音会把中间的字一起带走）。
  // 词与静音段重叠量超过此阈值才算「夹了字」，否则视为词尾衰减自然进入静音（2026-10-18）
  const OVERLAP_TOL = 0.15;
  function findNextSilenceEnd(periods, rawStart, windowEnd, words, excluded) {
    let best = null;
    for (const sp of periods) {
      if (sp.end > rawStart && sp.end <= windowEnd) {
        if (words && words.some(w => {
          if (!(w.end > rawStart && w.start < sp.end)) return false;
          // 词到sp.end结束（w.end≈sp.end）是词边界，不算夹字
          if (w.end >= sp.end - 0.02) return false;
          const overlap = Math.min(w.end, sp.end) - Math.max(w.start, rawStart);
          return overlap > OVERLAP_TOL;
        })) continue;
        if (excluded && excluded.some(ex => Math.min(sp.end, ex.end) - Math.max(sp.start, ex.start) > 0.02)) continue;
        if (best === null || sp.end < best) best = sp.end;
      }
    }
    return best;
  }

  // 在 [windowStart, rawEnd) 内找最后一个静音起点，用于裁保留段末尾。
  // words：同理，sp.start→rawEnd 之间夹了字就不吸附。
  function findLastSilenceStart(periods, rawEnd, windowStart, words, excluded) {
    let best = null;
    for (const sp of periods) {
      if (sp.start >= windowStart && sp.start < rawEnd) {
        if (words && words.some(w => {
          if (!(w.start < rawEnd && w.end > sp.start)) return false;
          // 词从sp.start开始（w.start≈sp.start）是词边界，不算夹字
          if (w.start <= sp.start + 0.02) return false;
          const overlap = Math.min(w.end, rawEnd) - Math.max(w.start, sp.start);
          return overlap > OVERLAP_TOL;
        })) continue;
        if (excluded && excluded.some(ex => Math.min(sp.end, ex.end) - Math.max(sp.start, ex.start) > 0.02)) continue;
        best = sp.start;
      }
    }
    return best;
  }

  /**
   * 保留词覆盖护栏（2026-11-08，watcher 实测事故）。
   *
   * 症状：用户在审核页把「无」改成「屋」并点「恢复这个字」，字幕里有了，
   * 音频里仍然被剪掉。watcher 前置校验直接拦下：
   *   ❌ finalCuts 吞掉保留词 3 个（「无」@78.09s、「心」@119.30s、「赢」@136.57s）
   * 根因：夹在两个静音段之间的超短单字（「无」只有 0.04s）在删除段取反 +
   * 静音吸附 + 起音校正后，会整段落在 keep 区间之外。原有的
   * overlapsRealWord 护栏要求重叠 > 0.05s，0.04s 的词永远触发不了。
   *
   * 这里在返回前兜底：凡是「不在删除集里的实词」都必须被某个 keep 覆盖；
   * 没覆盖就把时间上最近的 keep 段扩过来含住它（限幅 0.6s，避免把整段
   * 该剪的静音拉回来），实在太远才补一个独立小段。最后重新规范化合并。
   */
  function protectKeptWords(keeps, words, delIdx) {
    if (!words || !words.length || !keeps.length || !delIdx) return keeps;
    const out = keeps.map(k => ({ start: k.start, end: k.end }));
    // 2026-11-09：原来只要求 keep「覆盖词的时间戳」，可 ASR 词时间戳是近似的——
    // 保留段卡在字头时，真实的声母起音还在切点左边，于是「屋」这类短字被吃掉
    // （实测成片 31.20~31.42 静音，字幕有「屋」但听不到）。现在给每个保留词
    // 前后各留 60ms 余量、并保证至少 0.12s 覆盖，宁可多留一口气也不吞字。
    for (const w of words) {
      if (!w.text || delIdx.has(w._origIdx)) continue;   // 已删除的词不用保护
      const ws = w.start, we = Math.max(w.end, w.start + 0.02);
      if (out.some(k => k.start <= ws + 0.005 && k.end >= we - 0.005)) continue;
      let best = null, bd = Infinity;
      for (const k of out) {
        const d = k.start > we ? k.start - we : (k.end < ws ? ws - k.end : 0);
        if (d < bd) { bd = d; best = k; }
      }
      if (best && bd <= 0.6) {
        best.start = Math.min(best.start, Math.max(0, ws - 0.1));
        best.end = Math.max(best.end, we + 0.1);
      } else {
        out.push({ start: Math.max(0, ws - 0.1), end: we + 0.1 });
      }
    }
    out.sort((a, b) => a.start - b.start);
    const merged = [];
    for (const k of out) {
      const last = merged[merged.length - 1];
      if (last && k.start <= last.end + 0.005) last.end = Math.max(last.end, k.end);
      else merged.push({ start: k.start, end: k.end });
    }
    return merged;
  }

  /**
   * @param {{start:number,end:number}[]} deleteList 用户选中的删除段（无需排序）
   * @param {{start:number,end:number}[]} silencePeriods ffmpeg 检测的静音段
   * @param {number} duration 媒体总时长（秒）
   * @param {object} [opts] 覆盖默认阈值
   * @returns {{start:number,end:number}[]} 实际保留片段（已吸附 + 内部二次切）
   */
  function computeFinalKeeps(deleteList, silencePeriods, duration, opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    // 非对称喘气余量：起始(lead-in)与结尾(trail)可分别设置。
    // 未显式给 padStart/padEnd 时退回对称 padFrames，保持旧行为。
    const padStart = (opts && opts.padStart != null) ? opts.padStart : o.padFrames;
    const padEnd = (opts && opts.padEnd != null) ? opts.padEnd : o.padFrames;
    const periods = (silencePeriods || []).slice().sort((a, b) => a.start - b.start);
    // 真实语音段（非 isGap）：吸附时不许跨字，否则删一个静音会把中间的字一起带走
    // _origIdx：原始词表下标（含 gap），供 deletedWordIdx 对齐（2026-10-30 语音扩展）
    const wordsAll = (opts && Array.isArray(opts.words)) ? opts.words : null;
    const words = wordsAll ? wordsAll.map((w, i) => ({ w, i })).filter(x => !x.w.isGap).map(x => Object.assign({}, x.w, { _origIdx: x.i })) : null;

    // 1) 合并删除段
    const sorted = (deleteList || []).slice().sort((a, b) => a.start - b.start);
    const merged = [];
    for (const seg of sorted) {
      const last = merged[merged.length - 1];
      if (!last) { merged.push({ start: seg.start, end: seg.end }); continue; }
      // 两段之间夹了真字（哪怕只有 0.08s）就绝不合并——否则会把中间的字一起删掉
      const hasWordBetween = words && words.some(w => w.start < seg.start && w.end > last.end);
      if (hasWordBetween || seg.start > last.end + o.mergeGap) merged.push({ start: seg.start, end: seg.end });
      else last.end = Math.max(last.end, seg.end);
    }

    // 1.5) 删除段语音扩展（2026-10-30 根因修复：ASR 词时间戳漂移）
    // 词级删除区间以 ASR 词戳为界，但词戳是均摊近似值（低清晰度视频漂移可达 0.8s），
    // 重说/碎片的实际语音常常越出词界 → 「划掉了还能听到」。
    // 处理：由 silencePeriods 取反推导实际语音段；语音段只要与删除段相交、
    // 且不与任何保留词（原始 idx 不在 deletedWordIdx 的非 gap 词）冲突，就整段纳入删除。
    // 冲突检查保证绝不误删保留语音；无 deletedWordIdx 的旧调用方行为不变。
    const delIdx = (opts && Array.isArray(opts.deletedWordIdx)) ? new Set(opts.deletedWordIdx) : null;
    // 精确语音段优先（调用方用 ffmpeg silencedetect 实测）；缺省时由 silencePeriods 取反推导
    // （推导版受 silence_periods 能量阈值限制：弱语音会被判成静音而漏出删除区间）
    const speechSegs = (opts && Array.isArray(opts.speechSegments) && opts.speechSegments.length)
      ? opts.speechSegments
      : (() => {
          const segs = []; let prevE = 0;
          for (const s of periods) {
            if (s.start > prevE + 0.02) segs.push({ start: prevE, end: s.start });
            prevE = Math.max(prevE, s.end);
          }
          if (duration > prevE + 0.02) segs.push({ start: prevE, end: duration });
          return segs;
        })();
    const keptWordsRaw = [];
    const keptGapsRaw = [];   // 未删除 gap：停顿是要保留的，扩展绝不能吞（1.6 拆分也在它上面）
    if (delIdx && wordsAll) {
      wordsAll.forEach((w, i) => {
        if (w.end <= w.start) return;
        if (w.isGap) { if (!delIdx.has(i)) keptGapsRaw.push(w); }
        else if (!delIdx.has(i)) keptWordsRaw.push(w);
      });
      keptWordsRaw.sort((a, b) => a.start - b.start);
      keptGapsRaw.sort((a, b) => a.start - b.start);
      // chunk 化：语音段减去（保留词 + 未删除 gap）占用 → 剩余「无主语音」才可并入删除段。
      // 必须挖未删除 gap：连续快语速下整条音频是一个语音段，不挖会连片吞掉
      // 保留停顿与未删内容（实测 CUT 52.47~215.26 连片失控）。
      const freeChunks = (sp) => {
        const blocks = keptWordsRaw.concat(keptGapsRaw).sort((a, b) => a.start - b.start);
        const chunks = []; let cursor = sp.start;
        for (const kw of blocks) {
          if (kw.end <= cursor) continue;
          if (kw.start >= sp.end) break;
          if (kw.start > cursor + 0.02) chunks.push({ start: cursor, end: Math.min(kw.start, sp.end) });
          cursor = Math.max(cursor, kw.end);
        }
        if (cursor < sp.end - 0.02) chunks.push({ start: cursor, end: sp.end });
        return chunks;
      };
      for (const del of merged) {
        for (const sp of speechSegs) {
          const ov = Math.min(del.end, sp.end) - Math.max(del.start, sp.start);
          if (ov <= 0.02) continue;          // 不相交的语音段不碰
          for (const ch of freeChunks(sp)) {
            if (Math.min(del.end, ch.end) - Math.max(del.start, ch.start) > 0.02) {
              del.start = Math.min(del.start, ch.start);
              del.end = Math.max(del.end, ch.end);
            }
          }
        }
      }
      // 扩展后可能相邻，重新合并
      merged.sort((a, b) => a.start - b.start);
      for (let i = merged.length - 1; i > 0; i--) {
        if (merged[i].start <= merged[i - 1].end + o.mergeGap) {
          merged[i - 1].end = Math.max(merged[i - 1].end, merged[i].end);
          merged.splice(i, 1);
        }
      }
    }

    // 1.6) 相邻未删除 gap 的含音拆分（2026-10-31 修正版）：与删除段相邻（间隙 <0.15s）
    // 的未删除 gap，内部可能藏着 ASR 吞掉的重说/漂移语音（实测「你们心」藏在停顿 gap 里）。
    // 拆分：gap 内语音子段（>0.1s）并入删除、静音子段保留停顿。不相邻的 gap 不碰。
    if (delIdx && speechSegs.length) {
      const adjacentVoice = [];
      for (const g of keptGapsRaw) {
        const near = merged.some(d =>
          (d.end >= g.start - 0.15 && d.start <= g.end) ||
          (d.start <= g.end + 0.15 && d.end >= g.start));
        if (!near) continue;
        let gc = g.start; const silent = [];
        for (const s of speechSegs) {
          if (s.end <= gc) continue;
          if (s.start >= g.end) break;
          if (s.start > gc + 0.03) silent.push({ start: gc, end: Math.min(s.start, g.end) });
          gc = Math.max(gc, s.end);
        }
        if (gc < g.end - 0.03) silent.push({ start: gc, end: g.end });
        for (const s of speechSegs) {
          const ov = Math.min(g.end, s.end) - Math.max(g.start, s.start);
          if (ov > 0.1) adjacentVoice.push({ start: Math.max(g.start, s.start), end: Math.min(g.end, s.end), _gapVoice: true });   // 1.9 吞词护栏跳过（隐藏语音无词戳，护栏会误杀）
        }
        const gi = keptGapsRaw.indexOf(g);
        if (gi >= 0) {
          keptGapsRaw.splice(gi, 1);
          for (const s of silent) if (s.end - s.start > 0.05) keptGapsRaw.push(s);
          keptGapsRaw.sort((a, b) => a.start - b.start);
        }
      }
      if (adjacentVoice.length) {
        merged.push(...adjacentVoice);
        merged.sort((a, b) => a.start - b.start);
        for (let i = merged.length - 1; i > 0; i--) {
          if (merged[i].start <= merged[i - 1].end + o.mergeGap) {
            merged[i - 1].end = Math.max(merged[i - 1].end, merged[i].end);
            merged[i - 1]._snapSkip = merged[i - 1]._snapSkip || merged[i]._snapSkip;
            merged[i - 1]._gapVoice = merged[i - 1]._gapVoice || merged[i]._gapVoice;
            merged.splice(i, 1);
          }
        }
      }
    }

    // 1.8) 纯 gap 删除段末端的实测起音校正（2026-10-31 根因修复：静音段后一个字重播）
    // silence_periods 对静音「结束点」判定偏晚：下一保留词的软起音（气息/浊辅音）能量
    // 低于其阈值，被继续当成静音 → keep.start(=silEnd-0.2) 晚于实际起音 →
    // 跳段落点在人声里（后一个字重播一遍）、成片切掉字头。实测 5413：42 个静音删除段
    // 中 39 个落点掉进 -32dB 实测人声。
    // 处理（只动「纯 gap 删除段」= 区间内无被删词，无歧义）：实测语音段起点落在删除段
    // 内部、且语音延伸越过删除段末端（= 下一保留词提前开口）→ 删除段末端左移到起音前
    // 0.03s，并标记 _snapSkip——步骤 2 该 keep 直接以校正点为起点，不被 silence_periods
    // 的晚边界吸附回去。语音段起点在删除段之前（与被删语音连续、边界歧义）的不动。
    if (delIdx && wordsAll && speechSegs.length) {
      // 跨界判据（2026-11-01 v2）：实测语音段「起点在删除段内、延伸过删除段末端」
      // = 下一保留词提前开口（它连着保留区的语音就是证据）→ 对含被删词的段同样校正。
      // 旧版只校正纯 gap 段，实测「现」字重播正发生在含被删词的长段后（词标晚 0.1~0.4s）。
      // 若真是被删词的尾音越界，左移最多带进 ≤0.4s 的被删尾音（用户可再右拉）——
      // 而不校正则切掉保留字的头（更伤）。含被删词段要求起音段贴末端（≤0.4s）。
      // 起音检测用最灵敏细图（2026-11-01）：软起音（-32~-38dB）在自适应图上不可见，
      // 实测「现」字重播正因如此。细图缺失时退回 speechSegs。
      const onsetMap = (opts && Array.isArray(opts.fineSpeechSegments) && opts.fineSpeechSegments.length)
        ? opts.fineSpeechSegments : speechSegs;
      for (const del of merged) {
        const onset = onsetMap.find(s => s.start > del.start + 0.02 && s.start < del.end - 0.02 && s.end > del.end);
        if (!onset) continue;
        const hasDeletedWordNear = wordsAll.some((w, i) => !w.isGap && delIdx.has(i) && w.end > onset.start - 0.05 && w.start < del.end);
        if (hasDeletedWordNear && del.end - onset.start > 0.4) continue;   // 起音段过深且贴被删词标：歧义大，交人工
        del.end = Math.max(del.start + 0.05, onset.start - 0.03);
        del._snapSkip = true;
      }
    }

    // 1.9) 删除段吞词护栏（2026-11-01 根因修复：成片丢「白」）
    // edgeOverrides（人工拉界/审查种子）直接改写删除段边界，而全链路没有一道
    // 「删除段不得吞保留词」的校验——1.5 的冲突检查只防「扩展时吞词」，防不了
    // 给进来的边界本身就压在保留词上。实测 5413：停顿 gap [113.01,113.37] 的
    // 边界被拉到 112.712，把保留词「白」(112.81~113.01) 整字吞进删除段，
    // 成片「回头一算才明白」丢字；页面词级列表看不出（字没被选中删除）。
    // 处理（只收缩、不放大；保护对象=ASR 词戳口径的保留词，词戳漂移由 1.5/1.8 细图兜底）：
    //   与保留词重叠 >0.05s 的部分从删除段剜出；
    //   剜出的碎片：还压着被删词/被删停顿 → 保留净删除部分；
    //               什么都没压着 → 是坏边界切进保留语音的碎片，整块丢弃
    //               （否则会留下 100ms 级音频空洞，实测听感=字被啃掉一口）；
    //   整段被保留词吃光 → 原段保留（矛盾输入，交 Agent 边界审查兜底）。
    //   1.6 产的 _gapVoice 段不参与护栏（隐藏语音本就无词戳，护栏会误杀 1.6 的修复）。
    if (delIdx && wordsAll) {
      const keptWordsG = [];
      const deletedWordsG = [];
      const deletedGapsG = [];
      wordsAll.forEach((w, i) => {
        if (w.end <= w.start) return;
        const isDel = delIdx.has(i);   // wordsAll 下标=原始词表下标（delIdx 同口径；勿用 _origIdx——它只挂在过滤后的 words 上）
        if (w.isGap) { if (isDel) deletedGapsG.push(w); }
        else (isDel ? deletedWordsG : keptWordsG).push(w);
      });
      const carved = [];
      for (const del of merged) {
        if (del._gapVoice) { carved.push(del); continue; }
        let segs = [{ start: del.start, end: del.end, whole: true, _snapSkip: del._snapSkip }];
        for (const w of keptWordsG) {
          const next = [];
          for (const s of segs) {
            const ov = Math.min(s.end, w.end) - Math.max(s.start, w.start);
            if (ov <= 0.05) { next.push(s); continue; }
            if (w.start > s.start + 0.02) next.push({ start: s.start, end: w.start });
            if (w.end < s.end - 0.02) next.push({ start: w.end, end: s.end });
          }
          segs = next;
        }
        if (!segs.length) { carved.push({ start: del.start, end: del.end, _snapSkip: del._snapSkip }); continue; }
        for (const s of segs) {
          if (s.whole) { carved.push(s); continue; }   // 未被剜过：原样保留
          const hitsDeleted = deletedWordsG.some(w => Math.min(s.end, w.end) - Math.max(s.start, w.start) > 0.02)
            || deletedGapsG.some(g => Math.min(s.end, g.end) - Math.max(s.start, g.start) > 0.02);
          if (hitsDeleted) carved.push({ start: s.start, end: s.end });
          // 否则丢弃：坏边界切进保留词的空碎片
        }
      }
      merged.length = 0;
      merged.push(...carved.sort((a, b) => a.start - b.start));
      for (let i = merged.length - 1; i > 0; i--) {
        if (merged[i].start <= merged[i - 1].end + o.mergeGap) {
          merged[i - 1].end = Math.max(merged[i - 1].end, merged[i].end);
          merged[i - 1]._snapSkip = merged[i - 1]._snapSkip || merged[i]._snapSkip;
          merged[i - 1]._gapVoice = merged[i - 1]._gapVoice || merged[i]._gapVoice;
          merged.splice(i, 1);
        }
      }
    }

    // 2) 取反得保留段，并把边界吸附到最近静音
    const keepSegments = [];
    let cursor = 0;

    // ── 首段起点锚点（2026-11-02 用户反馈「开场静音偏长」后新增）──
    // 根因：开头静音往往长达 1~3s（开机/坐下/清嗓子），远超 lookBack=0.6s 的吸附窗口，
    // findNextSilenceEnd 在窗口内找不到静音终点 → 返回 null → 退回 cursor(=0)
    // → 成片第一段 [0, 第一句结束] 把整段开头静音原样带进成片。
    // 处理：首段（cursor===0）起点不早于「第一个保留词的起音 - padStart」，只收紧不放松。
    // 用保留词而不用 speechSegments：后者含呼吸/衣物摩擦，容易把底噪当语音锚点。
    let headVoiceStart = null;
    if (words && words.length) {
      for (const w of words) {
        if (!w.text || w.start <= 0) continue;              // 无字/零起点词不作锚点
        if (delIdx && delIdx.has(w._origIdx)) continue;      // 已被删除的词不作锚点
        if (headVoiceStart === null || w.start < headVoiceStart) headVoiceStart = w.start;
      }
    }
    const clampHeadStart = (t) => {
      if (headVoiceStart === null) return t;
      const target = Math.max(0, headVoiceStart - padStart);
      return t < target ? target : t;
    };
    for (const del of merged) {
      const gapHasWord = words && words.some(w => w.start < del.start && w.end > cursor);
      if (del.start > cursor + o.minKeepDur || (gapHasWord && del.start > cursor)) {
        const excluded = (opts && Array.isArray(opts.excludedGaps)) ? opts.excludedGaps : [];
        let silEnd = findNextSilenceEnd(periods, cursor, cursor + o.lookBack, words, excluded);
        // 2026-10-18 修复「身/有」字开头被切：cursor 可能是 GAP 删除段的 end（ASR 词 start），
        // 但 ASR 词级时间戳是均摊近似值——实际语音可能比 GAP.end 早 0.2s 就开始了。
        // 如果往后找不到静音，往前检查 cursor 是否落在某个静音段尾部，用实际静音 end 作为起点。
        let cursorIsWordEnd = false;
        let gapSilStart = null; // 2026-10-26: gapSil 回退的静音段 start，用于护栏校验
        if (silEnd === null) {
          const gapSil = periods.find(sp => sp.end < cursor && cursor - sp.end < 0.3 && sp.end - sp.start > 0.1);
          if (gapSil) {
            silEnd = gapSil.end;
            gapSilStart = gapSil.start;
          } else {
            cursorIsWordEnd = true;
          }
        }
        let trimmedStart;
        // 吸附护栏（2026-10-30）：silence_periods 会把弱语音误判成静音，吸附到它会把
        // 残留语音拉回保留区（实测「晨」尾音 37.62~37.86）。吸附目标落在实测语音内 → 放弃吸附。
        // 容差内缩（2026-10-31）：静音终点=语音段起点是正常边界，不算「语音内」；
        // 只有实测语音段真正包住吸附点（弱语音被误判为静音）才放弃吸附
        const inSpeech = (t) => speechSegs.some(s => t > s.start + 0.05 && t < s.end - 0.05);
        const silEndInSpeech = silEnd !== null && inSpeech(silEnd);
        if (del._snapSkip) {
          // 1.8 已按实测起音校正删除段末端：keep 直接以校正点为起点，
          // 不吸附 silence_periods（其静音终点偏晚，会把 keep 起点推回人声里）。
          trimmedStart = Math.max(0, cursor);
        } else if (silEnd !== null && !silEndInSpeech) {
          // 保持原逻辑：从静音段 end 往前 padStart=0.2s，保留语音开头弱音。
          // 注意：gapSil 回退时 silEnd 可能≈cursor（删除段 end），trimmedStart 会略小于 cursor，
          // 即 keep 会重叠删除段末尾一小段。这不是 bug——ASR 假戳的删除段 end 不准，
          // 真实语音可能比假戳早开始，这点「重叠」反而保护了字开头不被切掉。
          // 如果发现删除段末尾有残留语音（B4 重说词尾音），Agent 应手动调整删除段边界，
          // 而不是通过收紧算法护栏来解决（那会切掉正常语音的开头）。
          trimmedStart = silEnd - padStart;
        } else if (cursorIsWordEnd) {
          // 词级删除段后无静音（连续快语速）：keep 起点 = 删除段实际起点 cursor。
          // 起音预放由播放器落点保护窗（cut.end - 0.12）覆盖，keep 侧不动
          //（此前在此处回退 0.25s 会把起点拉进删除段内部 → keep 区间倒挂 → 大面积丢弃）。
          trimmedStart = Math.max(0, cursor);
        } else {
          // silEnd 落在实测语音内（吸附护栏触发）：用删除段实际起点，残留语音保持删除
          trimmedStart = Math.max(0, cursor);
        }

        const silStart = findLastSilenceStart(periods, del.start, del.start - o.lookBack, words, excluded);
        // 尾部吸附对称护栏：silStart 落在实测语音内 → 不吸附（残留语音保持删除）
        const silStartOk = silStart === null || !inSpeech(silStart);
        const trimmedEnd = (silStart !== null && silStartOk) ? silStart + padEnd : del.start;

        // 首段收紧开头静音（见上方「首段起点锚点」）
        if (cursor === 0) trimmedStart = clampHeadStart(trimmedStart);
        // 短于 minKeepDur 但中间夹了真字，也必须保留（不能把 0.08s 的字当碎片丢）
        if (trimmedEnd > trimmedStart + (gapHasWord ? 0 : o.minKeepDur)) {
          keepSegments.push({ start: trimmedStart, end: trimmedEnd });
        }
      }
      cursor = Math.max(cursor, del.end);
    }
    // ── 尾段保留（2026-10-15 修复「成片末尾有环境噪音」）──
    // 旧实现无条件 `end: duration`，即「最后删除段之后到视频末尾全保留」。这个假设在
    // 实测中不成立：视频末尾常有录制空转/环境底噪（本次 159.8s 素材，语音在 158.34s
    // 结束，剩下 1.43s 是 -48dB 的底噪，被原样带进成片，用户听到末尾两秒有噪音）。
    // 修正：尾段只保留到「最后一个非静音词结束 + padEnd」，不再延伸到 duration。
    // 无 words 护栏时（未传 opts.words）退回旧行为，保证向后兼容。
    if (words && words.length) {
      let lastWordEnd = -Infinity;
      for (const w of words) {
        if (w.isGap || !w.text) continue;
        if (w.end > lastWordEnd) lastWordEnd = w.end;
      }
      if (lastWordEnd === -Infinity) lastWordEnd = duration;
      // 语音收尾后留一点自然余量，但绝不超过尾噪起点；再兜一层 maxTail（默认 1.5s）
      const maxTail = (opts && opts.maxTail != null) ? opts.maxTail : 1.5;
      const tailEnd = Math.min(duration, Math.max(lastWordEnd + padEnd, lastWordEnd) + maxTail);
      if (cursor < tailEnd - o.minKeepDur) {
        const excluded2 = (opts && Array.isArray(opts.excludedGaps)) ? opts.excludedGaps : [];
        const silEnd = findNextSilenceEnd(periods, cursor, cursor + o.lookBack, words, excluded2);
        let trimmedStart = silEnd !== null ? silEnd - padStart : Math.max(0, cursor);
        // 整条视频没有删除段时，这里就是唯一一段——同样要收紧开头静音
        if (cursor === 0) trimmedStart = clampHeadStart(trimmedStart);
        const trimmedEnd = Math.max(trimmedStart + o.minKeepDur, Math.min(tailEnd, lastWordEnd + padEnd));
        if (trimmedEnd > trimmedStart + o.minKeepDur) {
          keepSegments.push({ start: trimmedStart, end: trimmedEnd });
        }
      }
    } else if (cursor < duration - o.minKeepDur) {
      const excluded2 = (opts && Array.isArray(opts.excludedGaps)) ? opts.excludedGaps : [];
      const silEnd = findNextSilenceEnd(periods, cursor, cursor + o.lookBack, words, excluded2);
      const trimmedStart = silEnd !== null ? silEnd - padStart : Math.max(0, cursor);
      keepSegments.push({ start: trimmedStart, end: duration });
    }

    // 3) 保留段内部长静音二次切割
    const excluded = (opts && Array.isArray(opts.excludedGaps)) ? opts.excludedGaps : [];
    const overlapsExcluded = (sp) => excluded.some(ex =>
      Math.min(sp.end, ex.end) - Math.max(sp.start, ex.start) > 0.02
    );
    const finalKeeps = [];
    for (const keep of keepSegments) {
      // 2026-10-18 修复：内部静音切割必须检查是否覆盖了真实词——
      // ffmpeg 会把轻声/单音节词（如轻声字「为」）误判为静音段，
      // 不检查就切会把整字删掉（实测「身为人」的「为」被切成两半）。
      const overlapsRealWord = (sp) => words && words.some(w =>
        Math.min(sp.end, w.end) - Math.max(sp.start, w.start) > 0.05
      );
      const internal = periods.filter(sp =>
        sp.start > keep.start + o.edgeMargin &&
        sp.end < keep.end - o.edgeMargin &&
        (sp.end - sp.start) >= o.minInternalSilence &&
        !overlapsExcluded(sp) &&  // 用户手动保留的静音段不切
        !overlapsRealWord(sp)     // 覆盖真实词的「假静音」不切（ffmpeg 误判轻声词）
      );
      let cur = keep.start;
      for (const sp of internal) {
        const segEnd = sp.start + padEnd;      // 上段结尾：静音开始 + 句尾余量
        const nextStart = sp.end - padStart;   // 下段开头：静音结束 - 句头余量（对称，与吸附路径一致）
        // 缓冲重叠（静音太短，padStart+padEnd 盖过整段静音）就不切这里——
        // 硬切会让两段间隔为负/零，等于切进字。保留整段，等下一个更长的内部静音。
        if (nextStart <= segEnd) continue;
        if (segEnd > cur + o.minKeepDur) finalKeeps.push({ start: cur, end: segEnd });
        cur = nextStart;
      }
      // 没被内部静音切过（cur===keep.start）就整段保留，不因 minKeepDur 丢字；切过的尾段仍按 minKeepDur 过滤
      if (cur === keep.start || keep.end > cur + o.minKeepDur) finalKeeps.push({ start: cur, end: keep.end });
    }

    // 最终规范化（2026-10-30）：语音扩展/吸附/内部切的交互可能产生重叠或乱序 keep 段，
    // 重叠会在成片里变成「重复播放」（实测 213.98~214.78 同时是 keep 和 cut）。
    // 排序 + 合并重叠，保证输出区间严格有序不重叠。
    finalKeeps.sort((a, b) => a.start - b.start);
    const normalized = [];
    for (const k of finalKeeps) {
      const last = normalized[normalized.length - 1];
      if (last && k.start <= last.end + 0.005) last.end = Math.max(last.end, k.end);
      else normalized.push({ start: k.start, end: k.end });
    }

    // 最后一道防线：保留词必须真的在成片音频里（见 protectKeptWords 注释）
    return protectKeptWords(normalized, words, delIdx);
  }

  // 区间相减：a 减去 b（两侧都已按 start 升序、内部不重叠），丢弃短于 minDur 的碎片。
  // 审核页用它算「算法切了、但用户没选」的误伤段（cuts − deleteSegs）。
  function intervalSubtract(a, b, minDur) {
    const min = minDur == null ? 0.02 : minDur;
    const out = [];
    for (const c of a) {
      let segs = [{ start: c.start, end: c.end }];
      for (const d of b) {
        const next = [];
        for (const s of segs) {
          if (d.end <= s.start || d.start >= s.end) { next.push(s); continue; }
          if (d.start > s.start) next.push({ start: s.start, end: d.start });
          if (d.end < s.end) next.push({ start: d.end, end: s.end });
        }
        segs = next;
      }
      for (const s of segs) if (s.end - s.start > min) out.push(s);
    }
    return out;
  }

  // 保留段取反 → 实际被切掉的区间（含吸附/二次切的「误伤」）
  function keepsToCuts(finalKeeps, duration) {
    const cuts = [];
    let cursor = 0;
    for (const k of finalKeeps) {
      if (k.start > cursor + 1e-6) cuts.push({ start: cursor, end: k.start });
      cursor = Math.max(cursor, k.end);
    }
    if (cursor < duration - 1e-6) cuts.push({ start: cursor, end: duration });
    return cuts;
  }

  return { computeFinalKeeps, keepsToCuts, intervalSubtract, DEFAULTS };
});
