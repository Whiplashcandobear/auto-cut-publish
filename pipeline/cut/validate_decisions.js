#!/usr/bin/env node
/**
 * validate_decisions.js —— A 分支 4 个决策产物的确定性自检（只读）
 *
 * 为什么存在（2026-11-11 实测）：
 *   headless Agent 写完决策文件后自己手写临时 Python 校验脚本，两次返工都不是
 *   JSON 写错，而是「校验代码本身」出错：
 *     ① 先去读还没写出来的 2_分析/边界审查/decisions.json → FileNotFoundError
 *     ② 手写代码漏了一个右括号 → SyntaxError
 *   每错一次就多烧一轮模型往返（spark-x2.6 一轮 30~490s）。
 *   本脚本把格式 / 下标 / 引号 / 封面这些确定性检查固定下来：Agent 只管写 4 个
 *   JSON，写齐后跑一条命令，报错就地改。只读，不改任何决策产物。
 *
 * 用法:   node validate_decisions.js <工作区>/剪口播
 * 退出码: 0 = 无 FAIL（可能有 WARN） · 1 = 有 FAIL · 2 = 用法/工作区错误
 *
 * 分级原则：FAIL = 会让导出/渲染出错或造成「画了删除线但字还在播」；
 *          WARN = 可能触发静默回退/降级，交 Agent 自己核对，不阻断流程。
 *          （宁可提示也不误伤：语义判断归 Agent，脚本只查机器能确定的事。）
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ws = process.argv[2];
if (!ws || !fs.existsSync(ws)) {
  console.error('用法: node validate_decisions.js <工作区>/剪口播');
  console.error('（提示：4 个决策文件要一次性写齐再跑自检，别先读后写）');
  process.exit(2);
}

const read = (rel) => {
  const p = path.isAbsolute(rel) ? rel : path.join(ws, rel);
  if (!fs.existsSync(p)) return { missing: true, path: p, value: null };
  try {
    return { missing: false, path: p, value: JSON.parse(fs.readFileSync(p, 'utf8')) };
  } catch (e) {
    return { missing: false, path: p, value: null, parseError: e.message };
  }
};

const results = [];
const pass = (m) => results.push({ level: 'PASS', m });
const warn = (m) => results.push({ level: 'WARN', m });
const fail = (m) => results.push({ level: 'FAIL', m });

const p = (...a) => path.join(ws, ...a);
// 与 export_final_subtitles.js 的 PUNCT_RE 保持一致（缺一个字符就会误报「字差不齐」）
const PUNCT = /[\s，。！？；、：,.!?;:"'“”‘’「」『』《》〈〉【】\[\]〔〕…—－-～~]/g;
const QUOTE = /["'“”‘’]/;

// ── 词表（下标范围基准）──
const wordsObj = read(p('1_转录', 'subtitles_words.json'));
const words = Array.isArray(wordsObj.value) ? wordsObj.value : [];
const lastEnd = words.length
  ? Number(words[words.length - 1] && words[words.length - 1].end) || 0 : 0;

// ── 4 个决策文件：存在 + 合法 JSON ──
const files = {
  decisions: read(p('2_分析', '边界审查', 'decisions.json')),
  speech: read(p('2_分析', 'speech_errors.json')),
  lines: read(p('2_分析', '字幕断句.json')),
  cover: read(p('2_分析', '封面.json')),
};
const label = {
  decisions: '边界审查/decisions.json', speech: 'speech_errors.json',
  lines: '字幕断句.json', cover: '封面.json',
};
for (const [k, f] of Object.entries(files)) {
  if (f.missing) fail(`${label[k]} 不存在 → 4 个文件要一次写齐；先写文件再跑自检，别先读后写`);
  else if (f.parseError) fail(`${label[k]} 不是合法 JSON：${f.parseError}`);
}
const missingCount = Object.values(files).filter(f => f.missing || f.parseError).length;
if (missingCount) {
  console.log(`🔍 决策产物自检 · ${ws}`);
  for (const r of results) console.log(`[${r.level}] ${r.m}`);
  console.log(`\n❌ ${missingCount} 个文件缺失/损坏（共 ${Object.keys(files).length} 个）。写齐后重跑本命令。`);
  process.exit(1);
}

// ── 错别字更正.json（第 5 个文件，2026-11-11：先修字、再断句）──
// 缺失只 WARN：有文案时脚本已自动更正一批；ASR-only 时它就是唯一的错字来源，必须在提示里点明。
{
  const corrFile = read(p('2_分析', '错别字更正.json'));
  if (corrFile.missing) {
    warn('错别字更正.json 不存在 —— 有文案时脚本自动更正已覆盖大部分；ASR-only 时等于错字没修，字幕会带错字');
  } else if (corrFile.parseError) {
    fail(`错别字更正.json 不是合法 JSON：${corrFile.parseError}`);
  } else {
    const val = corrFile.value;
    const map = (val && typeof val === 'object' && !Array.isArray(val))
      ? (val.corrections && typeof val.corrections === 'object' && !Array.isArray(val.corrections)
        ? val.corrections : val)
      : null;
    if (!map) {
      fail('错别字更正.json 必须是 {"corrections":{"<词下标>":"<正字>"}} 或 {"<词下标>":"<正字>"}');
    } else {
      const badIdx = [], badVal = [];
      for (const [k, v] of Object.entries(map)) {
        const wi = Number(k);
        if (!/^\d{1,6}$/.test(k) || !Number.isInteger(wi) || wi < 0 || wi >= words.length) badIdx.push(k);
        else if (typeof v !== 'string' || Array.from(v).length > 40) badVal.push(k);
      }
      if (badIdx.length) fail(`错别字更正.json 下标越界/非整数：${badIdx.slice(0, 5).join(',')}${badIdx.length > 5 ? ' …' : ''}（词表共 ${words.length} 个）`);
      if (badVal.length) fail(`错别字更正.json 正字不是字符串或超 40 字：${badVal.slice(0, 5).join(',')}`);
      if (!badIdx.length && !badVal.length) {
        const n = Object.keys(map).length;
        if (n === 0) pass('错别字更正.json：无补充条目（脚本自动更正已生效）');
        else pass(`错别字更正.json：${n} 条补充更正`);
        // 交叉检查：还没合并进 script_corrections.json 的话，导出端用不上
        const corr = read(p('1_转录', 'script_corrections.json'));
        const merged = (corr.value && corr.value.corrections) || {};
        const notMerged = Object.keys(map).filter(k => !Object.prototype.hasOwnProperty.call(merged, k));
        if (notMerged.length) {
          warn(`有 ${notMerged.length} 条更正还没合并进 script_corrections.json → 跑 `
            + `node pipeline/cut/merge_corrections.js "<工作区>/剪口播"（不合并的话导出/页面都看不到这些更正）`);
        }
      }
    }
  }
}

// ── speech_errors.json：delete_idx 整数 / 范围 / 去重 ──
let idxSet = new Set();
const errVal = files.speech.value;
const idx = errVal && errVal.delete_idx;
if (!errVal || typeof errVal !== 'object' || Array.isArray(errVal)) {
  fail('speech_errors.json 顶层必须是对象，形如 {"delete_sentences":[],"delete_idx":[...]}');
} else if (!Array.isArray(idx)) {
  fail('speech_errors.json 缺 delete_idx 数组（没有要删的词也要写空数组 []）');
} else {
  const nonInt = idx.filter(x => !Number.isInteger(x));
  const oob = words.length ? idx.filter(x => Number.isInteger(x) && (x < 0 || x >= words.length)) : [];
  const dup = idx.filter((x, i) => idx.indexOf(x) !== i);
  if (nonInt.length) fail(`delete_idx 含非整数：${JSON.stringify(nonInt.slice(0, 8))}`);
  if (oob.length) fail(`delete_idx 越界（词表共 ${words.length} 个词）：${JSON.stringify(oob.slice(0, 8))}`);
  if (dup.length) fail(`delete_idx 有重复下标：${JSON.stringify([...new Set(dup)].slice(0, 8))}`);
  if (!nonInt.length && !oob.length && !dup.length) {
    pass(`speech_errors.json：delete_idx ${idx.length} 个下标，整数 / 范围 / 去重均 OK`);
  }
  idxSet = new Set(idx.filter(Number.isInteger));
  if (!idx.length) warn('delete_idx 为空：确认本条确实没有要删的重说/口误');
}

// ── decisions.json：items 结构 + ref 格式 ──
const decVal = files.decisions.value;
const deleteRanges = [];
if (!decVal || typeof decVal !== 'object' || Array.isArray(decVal) || !Array.isArray(decVal.items)) {
  fail('decisions.json 必须是 {"items":[...]}，items 为数组');
} else {
  const bad = [];
  decVal.items.forEach((it, i) => {
    if (!it || typeof it !== 'object' || Array.isArray(it)) { bad.push(`#${i} 不是对象`); return; }
    if (typeof it.ref !== 'string' || !/^w\d+(-\d+)?$/.test(it.ref)) bad.push(`#${i} ref 格式应为 w253-270 或 w288，实际 ${JSON.stringify(it.ref)}`);
    if (typeof it.action !== 'string' || !it.action) bad.push(`#${i} 缺 action（delete/keep）`);
    if (typeof it.reason !== 'string' || !it.reason.trim()) bad.push(`#${i} 缺一句话 reason`);
    if (typeof it.ref === 'string' && /^w\d+(-\d+)?$/.test(it.ref) && it.action === 'delete') {
      const nums = it.ref.slice(1).split('-').map(Number);
      deleteRanges.push({ ref: it.ref, a: nums[0], b: nums.length > 1 ? nums[1] : nums[0] });
    }
  });
  if (bad.length) fail(`decisions.json items 有 ${bad.length} 处结构问题：${bad.slice(0, 6).join('；')}`);
  else pass(`decisions.json：${decVal.items.length} 条决策，ref/action/reason 齐全`);
}

// ── 交叉检查：标了 delete 的 ref 区间必须被 delete_idx 完整覆盖（第 7 节铁律）──
if (deleteRanges.length && idxSet.size) {
  const holes = [];
  for (const r of deleteRanges) {
    const miss = [];
    for (let i = r.a; i <= r.b; i++) if (!idxSet.has(i)) miss.push(i);
    if (miss.length) holes.push(`${r.ref} 缺 [${miss.slice(0, 8).join(',')}${miss.length > 8 ? '…' : ''}]`);
  }
  if (holes.length) {
    warn(`delete 决策的 ref 区间与 delete_idx 对不上：${holes.join('；')} → 按第 7 节核对是不是漏字（否则页面画了删除线、音频里那几个字还在播）`);
  } else {
    pass(`delete 决策 ${deleteRanges.length} 处的 ref 区间均被 delete_idx 完整覆盖（无空洞）`);
  }
}

// ── 字幕断句.json：lines 纯文本、不含引号 ──
const lineVal = files.lines.value;
let joined = '';
if (!lineVal || typeof lineVal !== 'object' || !Array.isArray(lineVal.lines) || !lineVal.lines.length) {
  fail('字幕断句.json 必须是 {"lines":[...]}，lines 为非空数组');
} else {
  const nonStr = lineVal.lines.map((x, i) => ({ x, i })).filter(o => typeof o.x !== 'string');
  if (nonStr.length) fail(`字幕断句.json lines 含非字符串：第 ${nonStr.slice(0, 5).map(o => o.i + 1).join(',')} 行`);
  const quoted = lineVal.lines.map((x, i) => ({ x, i })).filter(o => typeof o.x === 'string' && QUOTE.test(o.x));
  if (quoted.length) {
    fail(`字幕断句.json 第 ${quoted.slice(0, 5).map(o => o.i + 1).join(',')} 行含引号字符 → 行文本带引号会让字符对齐静默回退（见 背景资料/创作者.md）`);
  }
  const punct = lineVal.lines.map((x, i) => ({ x, i })).filter(o => typeof o.x === 'string' && /[，。！？；、,.!?;:]/.test(o.x));
  if (punct.length) warn(`字幕断句.json 第 ${punct.slice(0, 5).map(o => o.i + 1).join(',')} 行含标点 → 对齐会被过滤，建议写成纯文本`);
  joined = lineVal.lines.filter(x => typeof x === 'string').join('').replace(PUNCT, '');
  if (!nonStr.length && !quoted.length) pass(`字幕断句.json：${lineVal.lines.length} 行，均为纯文本字符串`);
  if (lineVal.lines.some(x => typeof x === 'string' && Array.from(x).length > 24)) {
    warn('有字幕行超过 24 字，成片换行可能偏长（建议贴近 16 字）');
  }
}

// ── 断句拼接 vs 文案字符数（差异过大 → 导出会静默走文案标点切分）──
const scriptObj = read(p('1_转录', 'feishu_script.json'));
const scriptText = scriptObj.value && typeof scriptObj.value.script === 'string'
  ? scriptObj.value.script.replace(PUNCT, '') : '';
if (joined && scriptText) {
  const gap = Math.abs(joined.length - scriptText.length);
  const ratio = gap / Math.max(joined.length, scriptText.length, 1);
  if (gap === 0) {
    pass(`断句拼接与文案逐字一致（${joined.length} 字）——导出会原样采用你的语义分行`);
  } else if (gap <= 3 || ratio <= 0.005) {
    // 2026-11-11：差几个字不再判失败。导出走 LCS 投影，能对齐；提示一句方便自查。
    pass(`断句拼接 ${joined.length} 字 vs 文案 ${scriptText.length} 字（差 ${gap} 字，≤0.5%）——导出按 LCS 投影，可用`);
  } else if (ratio <= 0.4) {
    warn(`断句拼接 ${joined.length} 字 vs 文案 ${scriptText.length} 字（差 ${gap} 字，${(ratio * 100).toFixed(1)}%）：多半是口播比文案多说了一截。`
      + '路径 A 按「每行匹配位置」投影（文案没有的字跳过）、路径 B 按位置投影，两种都能用；个别行可能断得偏，审核页可以手动调');
  } else {
    warn(`断句拼接 ${joined.length} 字 vs 文案 ${scriptText.length} 字（差 ${(ratio * 100).toFixed(0)}% → 对齐 <60%）：投影不可靠，导出会回退标点机械切分。`
      + '先确认是不是文案和口播基本两套话；若确认如此，改这段文案或按识别稿重写断句');
  }
}

// ── 断句正字是否真的落到字幕词表（2026-11-12：先修字、再断句的闭环校验）──
// 断句文件是纯文本，只用于分行；页面/成片文字来自 words.json + corrections，两条链互不相通。
// 11-12 事故：Agent 断句按文案写了「闭实」，错别字更正.json 却是空 {}，页面和成片都还是
// 「闭死」，而当时所有旧校验（9 PASS / 0 FAIL）全绿——因为没人拿断句和最终词表比过。
// 这里把「断句拼接」与「应用更正后的最终字幕文本」逐字对齐：
//   · 一对一单字差异（两边汉字）＝ 断句写了正字但字幕没改 → FAIL，给词下标和正字；
//   · 字幕多出的字 → WARN（可能是她有意多说的口语，也可能是该删的碎片，由 Agent 定）；
//   · 字幕少的字 → WARN（少说，按「字幕跟实际语音」不硬补）。
if (joined && scriptText && Math.abs(joined.length - scriptText.length) <= Math.max(3, Math.round(scriptText.length * 0.01))) {
  const PUNCT_CHAR = /[\s，。！？；、：,.!?;:"'“”‘’「」『』《》〈〉【】\[\]〔〕…—－-～~]/;
  const autoSel = read(p('2_分析', 'auto_selected.json'));
  const autoIdx = Array.isArray(autoSel.value) ? autoSel.value : [];
  const deleted = new Set([...idxSet, ...autoIdx]);
  const sc = read(p('1_转录', 'script_corrections.json'));
  const ac = read(p('2_分析', '错别字更正.json'));
  const acMap = (ac.value && typeof ac.value === 'object' && !Array.isArray(ac.value))
    ? ((ac.value.corrections && typeof ac.value.corrections === 'object') ? ac.value.corrections : ac.value) : {};
  const merged = Object.assign({}, (sc.value && sc.value.corrections) || {}, acMap || {});
  const subChars = [], subOwner = [];
  words.forEach((w, i) => {
    if (!w || w.isGap || deleted.has(i)) return;
    const t = merged[String(i)] !== undefined ? String(merged[String(i)]) : String(w.text || '');
    for (const ch of t) {
      if (PUNCT_CHAR.test(ch)) continue;
      subChars.push(ch); subOwner.push(i);
    }
  });
  const A = [...joined], B = subChars;
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const dpi = dp[i], dpi1 = dp[i + 1], ai = A[i];
    for (let j = m - 1; j >= 0; j--)
      dpi[j] = ai === B[j] ? dpi1[j + 1] + 1 : Math.max(dpi1[j], dpi[j + 1]);
  }
  const ops = [];
  let i0 = 0, j0 = 0;
  while (i0 < n && j0 < m) {
    if (A[i0] === B[j0]) { ops.push(['=', i0, j0]); i0++; j0++; }
    else if (dp[i0 + 1][j0] >= dp[i0][j0 + 1]) { ops.push(['-', i0, j0]); i0++; }
    else { ops.push(['+', i0, j0]); j0++; }
  }
  while (i0 < n) { ops.push(['-', i0, j0]); i0++; }
  while (j0 < m) { ops.push(['+', i0, j0]); j0++; }
  const cjk = ch => /[\u4e00-\u9fa5]/.test(ch || '');
  const wrong = [], extra = [], missing = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k][0] === '=') { k++; continue; }
    const group = [];
    while (k < ops.length && ops[k][0] !== '=') { group.push(ops[k]); k++; }
    const dels = group.filter(o => o[0] === '-'), ins = group.filter(o => o[0] === '+');
    if (dels.length === 1 && ins.length === 1) {
      const to = A[dels[0][1]], from = B[ins[0][2]];
      if (cjk(to) && cjk(from)) wrong.push({ wi: subOwner[ins[0][2]], from, to });
    } else {
      for (const o of ins) extra.push({ wi: subOwner[o[2]], ch: B[o[2]] });
      for (const o of dels) missing.push(A[o[1]]);
    }
  }
  if (wrong.length) {
    const detail = wrong.slice(0, 8).map(x =>
      `w${x.wi}「${(words[x.wi] && words[x.wi].text) || ''}」${x.from}→${x.to}`).join('；');
    fail(`识别稿有 ${wrong.length} 处识别错误还没修正到字幕词表（「先修正识别错误、再断句」没闭环）：${detail}`
      + ` → 把 {"<词下标>":"<正字>"} 补进 2_分析/错别字更正.json（历史文件名＝识别错误更正表；词含多字就写完整词），`
      + `再跑 merge_corrections.js；断句里写对不算数，字幕文字只认词表 + 更正映射`);
  } else {
    pass(`断句正字已全部落到字幕词表（比对 ${joined.length} 字，无未落地的一对一单字差异）`);
  }
  if (extra.length) {
    warn(`识别稿比文案多 ${extra.length} 字（${extra.slice(0, 8).map(x => `w${x.wi}「${x.ch}」`).join('、')}）：`
      + '这是用户现场多说的字，音频里有。按口径**不影响原意就酌情保留、保音画同步**，不强制删；'
      + '确认是整句重说/口误碎片才加进 speech_errors.json.delete_idx');
  }
  if (missing.length) {
    warn(`识别稿比文案少 ${missing.length} 字（${missing.slice(0, 8).join('')}）：用户少说或 ASR 漏识别，`
      + '按「字幕跟实际语音、保音画同步」不硬补');
  }
}

// ── 封面.json：title / time / candidates ──
const cov = files.cover.value;
if (!cov || typeof cov !== 'object' || Array.isArray(cov)) {
  fail('封面.json 必须是对象，形如 {"title":"…","time":5,"candidates":["…","…","…"]}');
} else {
  const t = cov.title;
  if (typeof t !== 'string' || !t.trim()) fail('封面.json 缺 title（非空字符串）');
  else if (Array.from(t).length > 14) {
    // 用户在审核页改过的超长标题是她的定稿（apply_review.js 会标 editedBy=page），
    // build_cover.py 按最长一行自适应字号，不该在这里把她改的字判成 FAIL。
    if (cov.editedBy === 'page') warn(`封面.json title ${Array.from(t).length} 字 > 14 字，但 editedBy=page（她在审核页改过，说了算），渲染会自适应字号`);
    else fail(`封面.json title 有 ${Array.from(t).length} 字，超过 14 字上限`);
  } else pass(`封面.json：title「${t}」${Array.from(t).length} 字，符合 ≤14 字`);
  if (typeof cov.time !== 'number' || !Number.isFinite(cov.time) || cov.time < 0) {
    fail('封面.json time 必须是 ≥0 的秒数（数字，不是字符串）');
  } else if (lastEnd && cov.time > lastEnd) {
    warn(`封面.json time=${cov.time}s 超过原片时长 ${lastEnd.toFixed(1)}s，选帧会取不到画面`);
  } else {
    pass(`封面.json：time=${cov.time}s 在有效范围内`);
  }
  const cands = cov.candidates;
  const feishuCands = scriptObj.value && Array.isArray(scriptObj.value.candidateTitles)
    ? scriptObj.value.candidateTitles.filter(Boolean) : [];
  if (!Array.isArray(cands) || cands.length !== 3 || cands.some(x => typeof x !== 'string' || !x.trim())) {
    warn(`封面.json candidates 不是 3 条非空文本（当前 ${Array.isArray(cands) ? cands.length : '缺失'}）→ ${feishuCands.length ? '飞书表有候选，页面会优先用表格的，可忽略' : '表格也没有候选，审核页会退化成现场规则生成，建议补 3 条'}`);
  } else {
    const over = cands.filter(x => Array.from(x).length > 14);
    if (over.length) warn(`封面.json 有 ${over.length} 条候选超过 14 字，页面会提示精简`);
    else pass('封面.json：3 条候选齐全且均 ≤14 字');
  }
}

// ── 汇总 ──
console.log(`🔍 决策产物自检 · ${ws}`);
for (const r of results) console.log(`[${r.level}] ${r.m}`);
const fails = results.filter(r => r.level === 'FAIL').length;
const warns = results.filter(r => r.level === 'WARN').length;
const passes = results.filter(r => r.level === 'PASS').length;
console.log(`──────── ${fails} FAIL / ${warns} WARN / ${passes} PASS ────────`);
if (fails) {
  console.log('❌ 有 FAIL：按上面提示就地改对应文件，改完重跑本命令，通过后再导出字幕。');
  process.exit(1);
}
console.log('✅ 无 FAIL，可以进第 ④ 步（WARN 请自己核对一眼，不影响继续）');
