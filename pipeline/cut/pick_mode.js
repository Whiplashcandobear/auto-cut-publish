#!/usr/bin/env node
/**
 * pick_mode.js —— 剪辑档位判定（轻档 / 重档）
 *
 * 为什么存在（2026-11-02）：
 *   SKILL.md 第 2 步列了 7 个必做子项（整句口误、B4 重说、能量验证、双向边界验证、
 *   断句、偏差碎片、边界审查）。全量做一条 4 分钟视频要几十次 ffmpeg + 试听。
 *   路径 A（有人盯着）慢一点无所谓；路径 B（Hermes 无人值守）就是成本放大器，
 *   而且其中大部分核验最终仍由用户在手机上重判一遍。
 *
 *   以前文档只写"必须"，Agent 只能全做或凭感觉跳。现在把判据脚本化。
 *
 * 判据（全部满足 → 轻档）：
 *   1) 删除量小：删除段总时长 < MAX_DEL_SECS(8s)，且删除段数 ≤ MAX_DEL_SEGS(8)
 *      （删除段数就是"边界对数"——每个删除段两端各有一次切点风险）
 *   2) 无 B4 候选：同句内没有"同一串词说了两遍"的模式
 *   3) 边界案例少：2_分析/边界审查/manifest.json 的 cases ≤ MAX_CASES(3)
 *
 * 阈值为什么这样定：一次实测（2026-11-02 那条 253s 片子）删除 6 段 / 4.96s / 85 词，
 * B4 候选 0、边界案例未跑 —— 这种量级靠 compute_keeps 的静音吸附 + 用户手机端复听就够，
 * 逐条做双向边界验证的收益远低于成本。删除段一多（>8 段）或单次删得多（>8s）才说明
 * 切点风险堆积，需要人工级核验。
 *
 * 轻档不做：B4 能量验证、双向边界验证、逐案听审、手调边界
 *          → 未处理的边界写进 decisions.json 标「待人工」，交给手机审核环
 * 轻档仍必须做：整句口误判定、断句决策、ASR-only 术语纠错、封面目检、srt 通读、
 *              以及【交付前 Agent 后审】（读 audit_deletions / verify_render_output 报告）
 *              —— 后审是路径 B 唯一的质量闸门，任何档位都不能省。
 *
 * 用法：
 *   node pick_mode.js <工作区>            # 工作区 = .../<时间戳>_<视频名>/剪口播
 *   node pick_mode.js <工作区> --json     # 只输出 JSON（给脚本消费）
 *
 * 退出码：0 判定成功（不管轻/重）· 1 工作区不可用
 */

'use strict';

const fs = require('fs');
const path = require('path');

const MAX_DEL_SECS = 8;    // 删除段总时长阈值
const MAX_DEL_SEGS = 8;    // 删除段段数阈值（= 边界对数）
const MAX_CASES = 3;       // 边界审查案例数阈值
const B4_GAP_WORDS = 8;    // 重说检测：两遍之间最多隔几个词
const B4_MIN_LEN = 2;      // 重说检测：重复串最短长度（2 个字）

function readJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; }
}

function fmt(t) { return `${t.toFixed(2)}s`; }

/** 删除词 → 删除段总时长（合并相邻下标） */
function deletedDuration(words, delIdx) {
  if (!delIdx || !delIdx.size) return { secs: 0, segs: 0, words: 0 };
  const idxs = [...delIdx].filter(i => i >= 0 && i < words.length).sort((a, b) => a - b);
  let secs = 0, segments = 0, runStart = null, runEnd = null;
  const flush = () => {
    if (runStart === null) return;
    const a = words[runStart], b = words[runEnd];
    const s = Number(a && a.start), e = Number(b && b.end);
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) secs += (e - s);
    segments += 1;
    runStart = runEnd = null;
  };
  for (const i of idxs) {
    if (runStart === null) { runStart = runEnd = i; continue; }
    if (i === runEnd + 1) { runEnd = i; continue; }
    flush(); runStart = runEnd = i;
  }
  flush();
  return { secs, segs: segments, words: idxs.length };
}

/**
 * B4 候选扫描：某个长度 ≥2 的词序列在附近（≤B4_GAP_WORDS 词）又出现一次。
 * 只做"有没有"，不做语义判断——真正的删留仍由 Agent 判（脚本会误判叠词）。
 *
 * 2026-11-03 重写，两个致命 bug：
 *   ① 原来逐句读 `s.words`，但 sentence_map.json 里每句只有 {startIdx,endIdx}，
 *      没有 words 字段 → 循环一次都不进 → **每条视频都报「B4 候选 0」**。
 *      实测：这条片子里「这些年这些年」「我跟你讲我跟你说」都没被发现。
 *   ② 只在句内扫，遇到停顿断句就漏（重说常常跨一个换气点）；
 *      现在改成对整条词流扫，自然覆盖跨句情况。
 * 另外注意：重说**不一定完全一样**（「我跟你讲」→「我跟你说」），
 * 精确匹配抓不到这类，那是 文案差异清单（diff_script_asr.js）负责的活。
 */
function findB4Candidates(allWords) {
  const out = [];
  const ws = (Array.isArray(allWords) ? allWords : []).filter(w => w && w.text && !w.isGap);
  const texts = ws.map(w => String(w.text).trim());
  const MAX_LEN = 4;
  for (let i = 0; i < texts.length; i++) {
    let matched = false;
    for (let len = MAX_LEN; len >= B4_MIN_LEN; len--) {
      if (i + len * 2 > texts.length) continue;
      const a = texts.slice(i, i + len).join('');
      if (a.length < 2) continue;             // 至少两个字，别把「我」「就」当重说
      for (let j = i + len; j + len <= texts.length && j <= i + len + B4_GAP_WORDS; j++) {
        if (texts.slice(j, j + len).join('') !== a) continue;
        out.push({
          text: a,
          // 分级：≥3 字（「这些年」「我跟你」）基本是真重说；2 字（「就是」「这一」）
          // 多半是虚词撞车，只作参考、不单独触发重档，否则每条视频都变重档。
          strength: a.length >= 3 ? 'strong' : 'weak',
          first: ws[i].start,
          second: ws[j].start,
          firstIdx: i,
          gapWords: j - (i + len),
        });
        i = j + len - 1;                      // 跳过已配对区间，避免同一处刷多条
        matched = true;
        break;
      }
      if (matched) break;
    }
  }
  return out;
}

function main() {
  const args = process.argv.slice(2);
  const jsonOnly = args.includes('--json');
  const ws = args.find(a => !a.startsWith('--'));
  if (!ws) {
    console.error('用法: node pick_mode.js <工作区> [--json]');
    process.exit(1);
  }
  const dir = (function resolve(p) {
    // 允许直接传 <时间戳>_<视频名>/（不含 剪口播）
    if (fs.existsSync(path.join(p, '2_分析'))) return p;
    if (fs.existsSync(path.join(p, '剪口播', '2_分析'))) return path.join(p, '剪口播');
    return p;
  })(ws);

  const wordsFile = path.join(dir, '1_转录', 'subtitles_words.json');
  if (!fs.existsSync(wordsFile)) {
    console.error(`❌ 找不到 ${wordsFile}（工作区不对，或还没跑 analysis）`);
    process.exit(1);
  }
  const words = readJSON(wordsFile, []);
  const errs = readJSON(path.join(dir, '2_分析', 'speech_errors.json'), {}) || {};
  const sentenceMap = readJSON(path.join(dir, '2_分析', 'sentence_map.json'), null);
  const manifest = readJSON(path.join(dir, '2_分析', '边界审查', 'manifest.json'), null);

  const delIdx = new Set((errs.delete_idx || []).map(Number));
  const del = deletedDuration(words, delIdx);
  const b4 = findB4Candidates(words);
  const b4Strong = b4.filter(x => x.strength === 'strong');
  const cases = Array.isArray(manifest && manifest.cases) ? manifest.cases.length : 0;
  const hasBoundaryAudit = !!manifest;

  const reasons = [];
  if (del.segs > MAX_DEL_SEGS || del.secs >= MAX_DEL_SECS) {
    reasons.push(`删除 ${del.segs} 段 / ${fmt(del.secs)}（阈值 ${MAX_DEL_SEGS} 段或 ${MAX_DEL_SECS}s）→ 切点风险堆积，需逐段双向核对`);
  }
  if (b4Strong.length >= 2) {
    reasons.push(`B4 重说候选 ${b4Strong.length} 处（≥3字）→ 需逐处能量验证（假戳会幻觉出重复词）`);
  }
  if (hasBoundaryAudit && cases > MAX_CASES) {
    reasons.push(`边界审查案例 ${cases} 个（阈值 ${MAX_CASES}）→ 需逐案听审`);
  }

  const mode = reasons.length ? 'heavy' : 'light';
  const result = {
    mode,
    reasons: mode === 'light'
      ? ['删除量小 / 无 B4 候选 / 边界案例少 → 走轻档，重活留给手机审核环']
      : reasons,
    metrics: {
      workspace: dir,
      deleteSegments: del.segs,
      deleteWords: del.words,
      deleteSeconds: +del.secs.toFixed(2),
      b4Candidates: b4.length,
      b4Strong: b4Strong.length,
      b4Detail: b4.slice(0, 8),
      boundaryCases: cases,
      boundaryAuditExists: hasBoundaryAudit,
      words: words.length,
    },
    mustDo: mode === 'light'
      ? ['整句口误判定', '断句决策', 'ASR-only 术语纠错（无文案时）', '封面目检', 'srt 通读', '交付前后审（两份报告照读、exit 3 照守）']
      : ['全量 7 项 + 交付前后审（两份报告照读、exit 3 照守）'],
    skip: mode === 'light'
      ? ['B4 能量验证', '双向边界验证', '逐案听审', '手调边界（未处理项写 decisions.json 标「待人工」）']
      : [],
  };

  if (jsonOnly) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`\n▶ 档位判定：${mode === 'light' ? '轻档（默认）' : '重档'}\n`);
    for (const r of result.reasons) console.log(`  · ${r}`);
    console.log('\n  指标：');
    console.log(`    删除段     ${result.metrics.deleteSegments} 处 / ${result.metrics.deleteSeconds}s（${result.metrics.deleteWords} 词）`);
    console.log(`    B4 候选    ${result.metrics.b4Candidates} 处`
      + `（≥3字 ${result.metrics.b4Strong} 处，虚词类 ${result.metrics.b4Candidates - result.metrics.b4Strong} 处仅供参考）`);
    console.log(`    边界案例   ${result.metrics.boundaryAuditExists ? result.metrics.boundaryCases + ' 个' : '未跑边界审查'}`);
    if (result.metrics.b4Detail.length) {
      console.log('    B4 明细（前 8）：');
      for (const d of result.metrics.b4Detail) {
        console.log(`      「${d.text}」@${d.first}s 与 @${d.second}s（间隔 ${d.gapWords} 词）`);
      }
    }
    console.log('\n  必须做：' + result.mustDo.join('、'));
    if (result.skip.length) console.log('  可跳过：' + result.skip.join('、'));
    console.log('');
  }
}

main();
