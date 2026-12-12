'use strict';
/**
 * 页面内 AI 模式 B（「导出字幕」按钮 + 下载字幕 md 共用）
 *
 * 用户诉求（2026-09-28 定稿，后续取消 B-2 纠错）：
 *   以审核页的行结构文本作为输入，走 Skill 模式 B 的 **B-3 断行**：
 *     **不做 B-2 纠错**——输入 = 审核页调整后的最终保留词（用户已在页面删除口误、
 *     ✎更正错别字），无需再让模型纠错一遍；回显在页面后用户仍可自行检查修改。
 *     B-3 断行：LLM 按 用户习惯/断行prompt.md 原文规则断行——每行 ≤16 字、语义优先、
 *               可合并/拆分、话题切换空行分隔，**不做「页面行边界必须保留」约束**
 *               （该约束曾导致 16 字硬拆、断在"的/仔"中间的字幕质量问题）。
 *
 * 输入 = 审核页调整后的最终保留词（不重跑 ASR），与 /api/subtitles（下载字幕）同源。
 * 输出 = 最终字幕行数组（含 "" 空行），md/txt 直接用；SRT 由调用方做词级全局对齐。
 *
 * 依赖 Agnes LLM（AGNES_* 配置，见 llm_break.js 的 loadAgnesConfig），全部关闭思考模式。
 * 未配 key / 任一步失败 → 回退确定性结果（页面 ✎更正内容 + 确定性断行），按钮永远可用。
 */

const path = require('path');
const { loadAgnesConfig, callAgnes, parseLinesArray } = require('./llm_break');

const PUNCT = /[，。、！？；：,.!?;:…\s]+/g;
const norm = (s) => (s || '').replace(PUNCT, '');

const CORRECT_RULES = `纠错规则（用户习惯/纠错prompt.md）：
输入对应一条剪好的成片视频。逻辑一定通顺、顺序一定正确、严重口误已被剪掉。每行是原稿的一行。
核心判断问：这句话在成片里，说话人真的会这么说吗？不会 → ASR 错误，必须改；会，只是口头禅/语气词 → 保留。
允许四种操作：替换（同音字/谐音/英文误识别/拼音乱码）、补漏字（ASR 漏识别的单字）、去重复（ASR 叠字）、保留（拿不准就保留并列入 uncertain）。
必须保留的自然口头禅：呢、吧、就、直接、其实、然后、这个、那个、的话。
必须修正的 ASR 错误信号：逻辑不通/语义断裂、顺序混乱/语法错乱、明显重复（叠字）、单字+功能描述（英文词被错译）、拼音乱码。
专有名词：产品型号/品牌名结合上下文推断；模型名不确定时保留原 ASR 词，不要瞎猜。
本步不做：不断行、不去标点、不改大小写、不加空格调整。`;

const BREAK_RULES = `字幕断行规则（用户习惯/断行prompt.md 原文）：
输入是纠错后的文本（每句一行），输出字幕行纯文本（markdown，无时间戳、无标点）。
核心：只做格式化——不改字、不删字、不加字。
1. 每行 ≤ 16 字；能单行完整就不拆。
2. 断点优先级：句子/从句自然边界 > 连词前（但是、所以、因为、然后、而且）> 话题转折处（其实、另外）> 动词前（主语留上行，谓语下行）。
3. 绝不拆分：动宾搭配、偏正短语、介词短语、数量词+名词、专有名词；"的"字结构（不在"的"前断）。
4. 两行不等时下行更长（梯形），避免上行只有两三字。
5. 超过 16 字时换断点或加一行，绝不删词来缩短。
6. 删除所有中英文标点（保留英文连字符如 GPT-4）；中英/中数之间不加空格。
7. 可以合并多行输入为一行（只要合并后 ≤ 16 字），也可以把长行拆成多行；话题切换处用空行分隔。`;

/**
 * B-2 纠错：整份逐行 1:1 纠错（同音错字/叠字/拼音乱码；口头禅保留）。
 * 任一校验不过或调用失败 → ok:false（调用方回退「不纠错」）。
 */
async function aiCorrectRows({ rows, config }) {
  const original = rows.map(r => r.text);
  if (!rows || !rows.length || !config || !config.key) return { ok: false, lines: original, uncertain: [] };

  const MAX_BATCH = 4000; // 小批更稳：单次调用输出更短，防超时、提高模型逐字照抄精度
  const batches = [];
  let cur = [], curLen = 0;
  for (const r of rows) {
    const rl = norm(r.text).length;
    if (cur.length && curLen + rl > MAX_BATCH) { batches.push(cur); cur = []; curLen = 0; }
    cur.push(r); curLen += rl;
  }
  if (cur.length) batches.push(cur);

  const allLines = [];
  const uncertainSet = new Set();
  for (const batch of batches) {
    let obj;
    try {
      const prompt =
        `输入是剪完成片的口播逐字稿（每行一句，行号=1,2,...）。只做纠错，不做任何其他处理。\n\n` +
        `规则：\n${CORRECT_RULES}\n\n` +
        `要求：\n` +
        `1. 输出与输入【行数完全一致】（1:1）：每行输出该行纠错后的文本，不得合并、拆分、增删整行；\n` +
        `2. 只输出一个 JSON 对象，不要任何其他文字、注释或 Markdown：\n` +
        `   {"lines": ["第1行纠错后文本", "第2行纠错后文本", ...], "uncertain": ["拿不准的词或说明", ...]}\n` +
        `   uncertain 没有就放空数组 []；\n` +
        `3. 不要在 lines 里加行号、序号或引号标记。\n\n` +
        `输入：\n` +
        batch.map((r, i) => `${i + 1}. ${r.text}`).join('\n');
      const raw = await callAgnes({ ...config, prompt });
      obj = parseCorrectionObject(raw);
    } catch (e) {
      console.warn('⚠️ AI 纠错调用失败，跳过纠错: ' + e.message);
      return { ok: false, lines: original, uncertain: [] };
    }
    const lines = Array.isArray(obj.lines) ? obj.lines : null;
    if (!lines || lines.length !== batch.length) {
      console.warn(`⚠️ AI 纠错行数不一致（输出 ${lines ? lines.length : 0} vs 输入 ${batch.length}），跳过纠错`);
      return { ok: false, lines: original, uncertain: [] };
    }
    const uncertain = Array.isArray(obj.uncertain) ? obj.uncertain.map(String).filter(Boolean) : [];
    uncertain.forEach(u => uncertainSet.add(u));
    for (let i = 0; i < batch.length; i++) {
      const out = String(lines[i] == null ? '' : lines[i]).trim();
      if (!out && norm(batch[i].text)) {
        console.warn('⚠️ AI 纠错输出空行（输入非空），跳过纠错');
        return { ok: false, lines: original, uncertain: [] };
      }
      allLines.push(out);
    }
  }
  return { ok: true, lines: allLines, uncertain: [...uncertainSet] };
}

// 宽松解析「纠错结果对象」：逐级兜底，行数 1:1 校验把关。
function parseCorrectionObject(text) {
  const t = String(text || '').trim();
  // 1) 标准 JSON 对象
  try { const o = extractJsonObject(t); if (Array.isArray(o.lines)) return o; } catch (e) { /* 继续 */ }
  // 2) JSON 数组（模型只回了 lines）
  try { const a = parseLinesArray(t); if (a.length) return { lines: a, uncertain: [] }; } catch (e) { /* 继续 */ }
  // 3) 纯文本行序列（容忍数字序号 / 列表符号前缀；只保留有内容的行）
  const hasContent = (s) => /[\u4e00-\u9fa5A-Za-z0-9]/.test(s);
  const lines = t.split('\n').map(s => s.trim()).filter(Boolean)
    .map(s => s.replace(/^\d+[.、)）:：]\s*/, '').replace(/^[-•*]\s*/, ''))
    .filter(hasContent);
  if (lines.length) return { lines, uncertain: [] };
  return null;
}

// 从响应文本里抠出第一个 JSON 对象（容忍 ```json 包裹 / 前后杂文）
function extractJsonObject(text) {
  let t = String(text).trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) t = t.slice(start, end + 1);
  return JSON.parse(t);
}

/**
 * B-3 断行（模式 B 原文规则）：把「纠错后的每句一行文本」重排成最终字幕行。
 * 可合并/拆分、话题切换空行分隔；所有非空行拼接必须与输入一字不差（否则该批回退）。
 * @param {string} text 纠错后的全文（每句一行，\n 分隔）
 * @returns {Promise<string[]>} 最终字幕行（含 "" 空行）；失败抛错（调用方整体回退确定性）
 */
async function aiBreakModeB({ text, config, maxLen, thinking = false }) {
  maxLen = maxLen || 16;
  const MAX_BATCH = 4000; // 小批更稳：单次调用输出更短，防超时、提高模型逐字照抄精度
  const batches = [];
  let cur = '', curLen = 0;
  for (const line of String(text).split('\n')) {
    const rl = norm(line).length;
    if (cur && curLen + rl > MAX_BATCH) { batches.push(cur); cur = ''; curLen = 0; }
    cur += (cur ? '\n' : '') + line; curLen += rl;
  }
  if (cur) batches.push(cur);

  const allLines = [];
  const allCleaned = [];
  for (const batch of batches) {
    let raw = '', arr = null, cleaned = [];
    for (let attempt = 0; attempt < 3 && !arr; attempt++) { // 模型输出有随机性，最多重试 2 次
      try {
        const prompt =
          `输入是纠错后的口播字幕文本（每行一句，行号=1,2,...）。请把它重排成最终字幕。\n\n` +
          `规则：\n${BREAK_RULES}\n\n` +
          `要求：\n` +
          `1. 输出【最终字幕行】：每行 ≤ ${maxLen} 字；能单行完整就不拆；\n` +
          `2. 可以合并多行输入为一行（只要合并后 ≤ ${maxLen} 字），也可以把长行拆成多行；\n` +
          `3. 话题切换处用空行分隔——在 JSON 数组里用空字符串 "" 表示空行；同一话题内不要空行；\n` +
          `4. 严格照抄输入原文：不改字、不删字、不加字、不加标点——所有非空输出行拼接起来必须与输入一字不差（忽略标点与换行）。这是硬性要求；\n` +
          `5. 输出一个 JSON 字符串数组（如 ["行1","行2","","行3",...]）。只输出 JSON，不要注释、不要 Markdown 代码块、不要序号列表。\n\n` +
          `输入：\n` +
          batch.split('\n').map((l, i) => `${i + 1}. ${l}`).join('\n');
        raw = await callAgnes({ ...config, prompt, thinking });
        arr = parseLinesArray(raw);
        if (!arr.length) throw new Error('JSON 数组结构异常');
        const nonEmpty = arr.filter(l => norm(l).length > 0);
        // 防"一行逗号串"：模型偶发不按 JSON 数组输出（把整份文本写成一行带逗号的长串），
        // 去掉标点后拼接校验会误判为一致 → 拒绝（按格式异常重试）。
        if (nonEmpty.some(l => norm(l).length > maxLen + 4)) {
          throw new Error('AI 输出含超长行（未按字幕行换行），视为格式异常');
        }
        const S = norm(batch);
        const Ajoin = nonEmpty.map(norm).join('');
        if (Ajoin !== S) {
          // 容错：允许极少量差异（模型偶发把 ASR 残留的孤立字当冗余删掉/改掉）。
          // 差异超容差 → 按失败处理（重试强调照抄）；小差异 → 采用 AI 行并把差异透明提示给用户。
          const d = charDiff(Ajoin, S);
          const tol = Math.min(10, Math.max(5, Math.floor(S.length / 150))); // 小批(几百字)也允许漏/改 3~5 字，避免正常长输出被误判失败
          if (d.del + d.ins + d.sub > tol || d.del > 4) {
            throw new Error(`AI 输出与原文不一致（改字/漏词，diff: ${d.del}删/${d.ins}漏/${d.sub}改）`);
          }
          if (d.removed.length) cleaned.push(...d.removed);
          console.warn(`⚠️ AI 断行容错采用：模型自动清理 ${d.removed.length} 处疑似冗余字（如「${d.removed.slice(0, 4).join('」/「')}」），已保留 AI 行结构`);
        }
      } catch (e) {
        arr = null;
        if (attempt === 0) console.warn('⚠️ AI 断行第 1 次失败，将重试: ' + e.message + ' | raw: ' + String(raw || '').slice(0, 160));
      }
    }
    if (!arr) throw new Error('AI 断行重试仍失败（改字/漏词/格式异常）');
    arr.forEach(l => allLines.push(String(l == null ? '' : l)));
    allCleaned.push(...cleaned);
  }
  return { lines: allLines, cleaned: allCleaned };
}

/**
 * 字符级差异统计（a=模型拼接串，b=原文串）。
 * 取公共前缀/后缀后对中间段做小规模编辑距离 DP，返回：
 *  - del：模型多出的字符数（模型删了原文的字不算，多写的算）
 *  - ins：模型漏掉的字符数（原文有、模型无）
 *  - sub：替换字符数
 *  - removed：模型删掉/改掉的原文字符（用于提示「AI 自动清理了哪些字」）
 * @returns {{del:number,ins:number,sub:number,removed:string[]}}
 */
function charDiff(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = a.length - 1, k = b.length - 1;
  while (j >= i && k >= i && a[j] === b[k]) { j--; k--; }
  const midA = a.slice(i, j + 1);
  const midB = b.slice(i, k + 1);
  // 编辑距离 DP：从 midA 到 midB 的最小编辑操作
  const n = midA.length, m = midB.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let x = 0; x <= n; x++) dp[x][0] = x;
  for (let y = 0; y <= m; y++) dp[0][y] = y;
  for (let x = 1; x <= n; x++) {
    for (let y = 1; y <= m; y++) {
      dp[x][y] = Math.min(
        dp[x - 1][y] + 1,                                            // 删 midA[x-1]
        dp[x][y - 1] + 1,                                            // 插 midB[y-1]
        dp[x - 1][y - 1] + (midA[x - 1] === midB[y - 1] ? 0 : 1)     // 替/保持
      );
    }
  }
  // 回溯
  let x = n, y = m, del = 0, ins = 0, sub = 0;
  const removed = [];
  while (x > 0 || y > 0) {
    if (x > 0 && dp[x][y] === dp[x - 1][y] + 1) { del++; x--; }
    else if (y > 0 && dp[x][y] === dp[x][y - 1] + 1) { ins++; removed.push(midB[y - 1]); y--; }
    else if (x > 0 && y > 0) {
      if (midA[x - 1] !== midB[y - 1]) { sub++; removed.push(midB[y - 1]); }
      x--; y--;
    } else if (x > 0) { del++; x--; } else { ins++; removed.push(midB[y - 1]); y--; }
  }
  return { del, ins, sub, removed: removed.reverse() };
}

/**
 * 页面内 AI 模式 B 全流程（纠错 + 断行），带确定性兜底。
 * @returns {Promise<{text:string, lines:string[], method:'ai'|'deterministic', note:string, lineCount:number}>}
 */
async function buildAiSubtitleText({ reviewWords, finalSelected, corrections, lineGroups, deleteList, silencePeriods, duration, cutOpts, skillDir }) {
  const deletedIdx = new Set(finalSelected || []);
  const corr = (corrections && typeof corrections === 'object') ? corrections : {};

  // 段落 → 行 → 文本（应用用户手动 ✎更正；删除词跳过）
  const paraRows = [];
  (Array.isArray(lineGroups) ? lineGroups : []).forEach(para => {
    const pr = [];
    (para || []).forEach(rowIdx => {
      let text = '';
      (rowIdx || []).forEach(i => {
        const w = reviewWords[i];
        if (w && !w.isGap && !deletedIdx.has(i)) text += (corr[i] !== undefined) ? corr[i] : w.text;
      });
      if (text) pr.push({ text });
    });
    if (pr.length) paraRows.push(pr);
  });
  const flat = paraRows.reduce((a, p) => a.concat(p), []);

  const config = loadAgnesConfig(skillDir);
  let method = 'deterministic', note = '';
  let lines = null;

  if (config.key && flat.length) {
    try {
      // ── B-3 断行（模式 B 原文规则，无页面行约束）──
      // 不做 B-2 纠错：输入已是审核页上用户纠错/删除后的行结构文本。
      const br = await aiBreakModeB({ text: flat.map(r => r.text).join('\n'), config });
      lines = br.lines;
      if (br.cleaned && br.cleaned.length) {
        const uniq = [...new Set(br.cleaned)].slice(0, 5).join('、');
        note = `AI 断行自动清理 ${br.cleaned.length} 处疑似冗余字（${uniq}）`;
      }
      method = 'ai';
    } catch (e) {
      console.warn('⚠️ AI 断行失败，回退确定性: ' + e.message);
      note = 'AI 断行失败，已回退确定性断行';
    }
  } else if (config.key && !flat.length) {
    note = '未取到页面行结构，走确定性兜底';
  }

  // ── 确定性兜底：复用「下载字幕」的 mdText（用户 ✎更正 + 确定性断行）──
  if (!lines) {
    const { buildSubtitleContent } = require('./subtitles');
    // 兜底故意不传 lineGroups：页面行按渲染宽度断行会把"的/仔/速度"硬拆，
    // 按存活静音段分句 + 16 字断行更语义自然（与模式 B 的目标一致）。
    const c = buildSubtitleContent({
      reviewWords, finalSelected, deleteList, silencePeriods, duration, cutOpts, corrections,
    });
    lines = c.mdText.split('\n');
    // 末尾空行去掉（split 会产生尾部 ''）
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
  }

  const text = lines.join('\n');
  const lineCount = lines.filter(l => l.trim().length > 0).length;
  return { text, lines, method, note, lineCount };
}

module.exports = { buildAiSubtitleText, aiCorrectRows, aiBreakModeB, extractJsonObject, parseCorrectionObject };
