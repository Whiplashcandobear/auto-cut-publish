'use strict';
/**
 * Agnes LLM 精细断行（导出字幕用）
 *
 * 职责：把审核页传来的「页面行结构」整份交给大模型，严格按 用户习惯/断行prompt.md
 * 的规则输出【全量】最终字幕行（不只处理长行）。文本来自审核页调整后的保留词，
 * 不重跑 ASR。
 *
 * 设计：
 *  - 输入 = 页面行（每行一行、带行号），页面行边界必须保留：不合并两行；
 *    超过 16 字的行拆成多行（尽量均分、断点自然），能单行完整就不拆；
 *  - 输出 = JSON 字符串数组（最终字幕行，按内容顺序）；
 *  - 服务端逐批校验：所有输出行拼接（去标点）必须与输入一字不差，否则整批回退确定性断行；
 *    行边界由 subtitles.js 的 alignAiAll 二次校验（每行不得跨越页面行）；
 *  - 长文本分批（每批约 8000 字），控制单次调用规模与超时；
 *  - enable_thinking=false（关闭思考模式）；
 *  - 配置：AGNES_BASE_URL / AGNES_MODEL / AGNES_API_KEY
 *    读取顺序：环境变量 > $SKILL_DIR/.env（skill 根目录）；没配 key 则跳过 AI。
 */

const fs = require('fs');
const path = require('path');

function loadAgnesConfig(skillDir) {
  const env = {};
  const envFile = path.join(skillDir, '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  const key = process.env.AGNES_API_KEY || env.AGNES_API_KEY || '';
  const base = (process.env.AGNES_BASE_URL || env.AGNES_BASE_URL || 'https://apihub.agnes-ai.com/v1').replace(/\/+$/, '');
  const model = process.env.AGNES_MODEL || env.AGNES_MODEL || 'agnes-3.0-flash';
  return { key, base, model };
}

// 断行prompt.md 的规则原文（嵌入 prompt，让模型按规范执行）
const RULES = `字幕断行规则（断行prompt.md）：
核心：只做格式化——不改字、不删字、不加字。
1. 每行 ≤ 16 字；能单行完整就不拆。
2. 断点优先级：句子/从句自然边界 > 连词前（但是、所以、因为、然后、而且）> 话题转折处（其实、另外）> 动词前（主语留上行，谓语下行）。
3. 绝不拆分：动宾搭配、偏正短语、介词短语、数量词+名词、专有名词；"的"字结构（不在"的"前断）。
4. 长行尽量均分换两行或多行，避免某一小行只有 1~2 个字；两行不等时下行更长（梯形）。
5. 超过 16 字时换断点或加一行，绝不删词来缩短。
6. 删除所有中英文标点（保留英文连字符如 GPT-4）；中英/中数之间不加空格；英文单词之间保留空格。`;

async function callAgnes({ base, key, model, prompt, thinking = false }) {
  const res = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: '你是字幕断行助手。只按规则换行，严格输出要求的 JSON，不要输出任何其他文字、注释或 Markdown。' },
        { role: 'user', content: prompt },
      ],
      chat_template_kwargs: { enable_thinking: !!thinking },
    }),
    signal: AbortSignal.timeout(120000) // 120s：模式 B 大输入断行更稳（60s 曾超时）,
  });
  if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + (await res.text()).slice(0, 200));
  const data = await res.json();
  const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!content) throw new Error('空响应');
  return content;
}

// 从响应文本里抠出第一个 JSON 数组（容忍 ```json 包裹 / 前后杂文）
function extractJsonArray(text) {
  let t = String(text).trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  const start = t.indexOf('[');
  const end = t.lastIndexOf(']');
  if (start >= 0 && end > start) t = t.slice(start, end + 1);
  const arr = JSON.parse(t);
  return Array.isArray(arr) ? arr : [];
}

// 宽松解析「最终字幕行数组」：模型偶尔不按格式输出，逐级兜底；结果最后由拼接校验把关。
function parseLinesArray(text) {
  const t = String(text || '').trim();
  if (!t) return [];
  // 1) 标准 JSON 数组（含 ```json 包裹 / 前后杂文）
  try {
    const a = extractJsonArray(t);
    if (a.length) return a.map(String);
  } catch (e) { /* 继续下一级 */ }
  // 2) JSON 对象包裹 {"lines": [...]} 等
  try {
    const stripped = t.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
    const o = JSON.parse(stripped);
    if (Array.isArray(o)) return o.map(String);
    if (o && Array.isArray(o.lines)) return o.lines.map(String);
  } catch (e) { /* 继续下一级 */ }
  // 3) 宽松：引号字符串序列
  const quoted = t.match(/"(?:[^"\\]|\\.)*"/g);
  if (quoted && quoted.length) return quoted.map(s => s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
  // 4) 纯文本行序列（容忍数字序号 / 列表符号前缀；只保留有内容的行）
  const hasContent = (s) => /[\u4e00-\u9fa5A-Za-z0-9]/.test(s);
  const lines = t.split('\n').map(s => s.trim()).filter(Boolean)
    .map(s => s.replace(/^\d+[.、)）:：]\s*/, '').replace(/^[-•*]\s*/, ''))
    .filter(hasContent);
  if (lines.length) return lines;
  return [];
}

// 去标点（与 subtitles.js stripPunct 一致的轻量版，用于比对）
const PUNCT = /[，。、！？；：,.!?;:…\s]+/g;
const norm = (s) => (s || '').replace(PUNCT, '');

/**
 * 逐行对齐：AI 断行输出（flat，顺序对应输入行）按输入行归组。
 * 只有「该行拼接与原文一字不差」才采用 AI 结果；改字/漏词/合并的行标记为 null
 * （调用方对该行回退确定性断行）。
 * 算法要点：
 *  - 拼接匹配：累积 AI 输出行直到与目标行文本（去标点）相等；
 *  - 超长即停：push 前若会超过目标长度 → 该输出行不属于本行，不消费；
 *  - 失败行强制消费 1 行：模型「页面行边界保留」时每输入行至少 1 个输出行，
 *    改字变长/合并导致本行未消费任何输出时，丢弃 1 行再进下一行，避免连锁错位。
 * @param {{text:string}[]} rows 输入行
 * @param {string[]} aiLines AI 输出的最终字幕行（flat）
 * @returns {(string[]|null)[]} 每输入行：AI 子行数组，或 null（该行回退）
 */
function partialAlign(rows, aiLines) {
  const out = new Array(rows.length).fill(null);
  let li = 0;
  for (let i = 0; i < rows.length; i++) {
    const target = norm(rows[i].text);
    if (!target) { out[i] = null; continue; }
    let acc = '', taken = [];
    let matched = false;
    while (li < aiLines.length) {
      const seg = norm(aiLines[li]);
      if (!seg) { li++; continue; }
      if (acc === target) { matched = true; break; }
      if (acc.length + seg.length > target.length) break; // 该 seg 必导致超长：不属于本行
      acc += seg; taken.push(aiLines[li]); li++;
      if (acc === target) { matched = true; break; }
    }
    if (!matched) {
      // 该行 AI 失败：若一个输出行都没消费（改字变长/合并），强制消费 1 行避免与后续行错位
      if (taken.length === 0 && li < aiLines.length) li++;
      out[i] = null;
      continue;
    }
    out[i] = taken;
  }
  return out;
}

/**
 * 宽松断行（导出字幕用）：与 aiBreakAllRows 同样的分批 + 调用 + 宽松解析 + 重试，
 * 但校验用 partialAlign 逐行兜底——模型改字/漏词的行单独标记 null（调用方回退确定性），
 * 其余行保留 AI 结果，**不**因个别行改字而整批抛错。
 * @param {object} o 同 aiBreakAllRows
 * @returns {Promise<{ok:boolean, aligned:(string[]|null)[]}>} aligned 与 rows 平行
 * JSON 结构异常重试 2 次仍失败 → 抛错（调用方整体回退）
 */
async function aiBreakRowsLenient({ rows, maxLen, config }) {
  if (!rows || !rows.length || !config || !config.key) return { ok: false, aligned: [] };

  const MAX_BATCH = 4000;
  const batches = [];
  let cur = [], curLen = 0;
  for (const r of rows) {
    const rl = norm(r.text).length;
    if (cur.length && curLen + rl > MAX_BATCH) { batches.push(cur); cur = []; curLen = 0; }
    cur.push(r); curLen += rl;
  }
  if (cur.length) batches.push(cur);

  const head =
    `输入是按审核页分行后的字幕文本（每行一行，行号=1,2,...）。这些行是最终字幕的基底：` +
    `页面行边界必须保留（不得把两行合并成一行），只有超过 ${maxLen} 字的行才需要拆成多行。\n\n` +
    `规则：\n${RULES}\n\n` +
    `要求：\n` +
    `1. 输出【最终字幕行】：每行 ≤ ${maxLen} 字；能单行完整就不拆；超过 ${maxLen} 字的行拆成 2 行或多行，尽量均分、断点自然、语义完整；\n` +
    `2. 一行输入可以对应一行输出，也可以拆成多行输出；输出按内容顺序排列；\n` +
    `3. 不改字、不删字、不加字、不加标点——所有输出行拼接起来必须与输入一字不差（忽略标点）。这是硬性要求；\n` +
    `4. 输出一个 JSON 字符串数组（如 ["行1","行2",...]），每个元素是一行字幕。只输出 JSON，不要注释、不要 Markdown 代码块、不要序号列表。\n\n`;
  const inputOf = (batch) => batch.map((r, i) => `${i + 1}. ${r.text}`).join('\n');

  const allAligned = [];
  for (const batch of batches) {
    let aligned = null, raw = '';
    for (let attempt = 0; attempt < 2 && !aligned; attempt++) {
      try {
        const prompt = attempt
          ? head + `注意：你上一次输出与输入不一致（改字或漏词）。这一次必须逐字照抄输入原文，一个字符都不能改、不能漏；只允许把超过 ${maxLen} 字的行拆成多行。\n\n输入：\n` + inputOf(batch)
          : head + `输入：\n` + inputOf(batch);
        raw = await callAgnes({ ...config, prompt });
        const arr = parseLinesArray(raw);
        if (!arr.length) throw new Error('JSON 数组结构异常');
        aligned = partialAlign(batch, arr);
        const bad = aligned.filter(a => !a).length;
        if (bad > 0 && attempt === 0) {
          console.warn(`⚠️ AI 断行 ${bad}/${batch.length} 行与原文不一致，重试 1 次 | raw: ` + String(raw || '').slice(0, 160));
          aligned = null; // 触发重试
        }
      } catch (e) {
        aligned = null;
        if (attempt === 0) console.warn('⚠️ AI 断行第 1 次调用失败，重试 1 次: ' + e.message + ' | raw: ' + String(raw || '').slice(0, 160));
      }
    }
    if (!aligned) {
      console.warn('⚠️ AI 断行重试仍失败，逐行兜底失效 | raw: ' + String(raw || '').slice(0, 200));
      throw new Error('AI 断行失败（调用两次均异常）');
    }
    allAligned.push(...aligned);
  }
  return { ok: true, aligned: allAligned };
}

/**
 * 全量页面行 → AI 全量字幕行。
 * @param {object} o
 * @param {{key:number,text:string}[]} o.rows 所有页面行（key = 该行首个保留词 idx，仅用于定位）
 * @param {number} o.maxLen 单行上限（16）
 * @param {object} o.config loadAgnesConfig 的结果
 * @returns {Promise<{ok:boolean, lines:string[]}>} lines = 最终字幕行（flat，按内容顺序）
 * 任一校验不过 → 抛错（调用方整体回退确定性断行）
 */
async function aiBreakAllRows({ rows, maxLen, config }) {
  if (!rows || !rows.length || !config || !config.key) return { ok: false, lines: [] };

  // 分批：每批约 4000 字（长文本模型更易丢字/改字，小批提高成功率），控制单次调用规模
  const MAX_BATCH = 4000;
  const batches = [];
  let cur = [], curLen = 0;
  for (const r of rows) {
    const rl = norm(r.text).length;
    if (cur.length && curLen + rl > MAX_BATCH) { batches.push(cur); cur = []; curLen = 0; }
    cur.push(r); curLen += rl;
  }
  if (cur.length) batches.push(cur);

  const allLines = [];
  for (const batch of batches) {
    const head =
      `输入是按审核页分行后的字幕文本（每行一行，行号=1,2,...）。这些行是最终字幕的基底：` +
      `页面行边界必须保留（不得把两行合并成一行），只有超过 ${maxLen} 字的行才需要拆成多行。\n\n` +
      `规则：\n${RULES}\n\n` +
      `要求：\n` +
      `1. 输出【最终字幕行】：每行 ≤ ${maxLen} 字；能单行完整就不拆；超过 ${maxLen} 字的行拆成 2 行或多行，尽量均分、断点自然、语义完整；\n` +
      `2. 一行输入可以对应一行输出，也可以拆成多行输出；输出按内容顺序排列；\n` +
      `3. 不改字、不删字、不加字、不加标点——所有输出行拼接起来必须与输入一字不差（忽略标点）。这是硬性要求；\n` +
      `4. 输出一个 JSON 字符串数组（如 ["行1","行2",...]），每个元素是一行字幕。只输出 JSON，不要注释、不要 Markdown 代码块、不要序号列表。\n\n`;
    const input = batch.map((r, i) => `${i + 1}. ${r.text}`).join('\n');

    // 校验不过自动重试 1 次（模型偶发改字/漏词；重试时强调逐字照抄原文）
    let raw = '', arr = null, lastErr = null;
    for (let attempt = 0; attempt < 2 && !arr; attempt++) {
      try {
        const prompt = attempt
          ? head + `注意：你上一次输出与输入不一致（改字或漏词）。这一次必须逐字照抄输入原文，一个字符都不能改、不能漏；只允许把超过 ${maxLen} 字的行拆成多行。\n\n输入：\n` + input
          : head + `输入：\n` + input;
        raw = await callAgnes({ ...config, prompt });
        arr = parseLinesArray(raw);
        if (!arr.length) throw new Error('JSON 数组结构异常');
        // 校验：输出拼接（去标点）必须与整批原文一字不差
        const fullText = batch.map(r => r.text).join('');
        if (arr.map(norm).join('') !== norm(fullText)) throw new Error('AI 输出与原文不一致（可能改字/漏词）');
      } catch (e) {
        lastErr = e;
        arr = null;
        if (attempt === 0) {
          console.warn('⚠️ AI 断行第 1 次校验失败，重试 1 次: ' + e.message + ' | raw: ' + String(raw || '').slice(0, 160));
        }
      }
    }
    if (!arr) {
      console.warn('⚠️ AI 断行重试仍失败: ' + (lastErr && lastErr.message) + ' | raw: ' + String(raw || '').slice(0, 200));
      throw lastErr || new Error('AI 断行失败');
    }
    arr.forEach(l => { if (norm(l).length > 0) allLines.push(l); });
  }

  return { ok: allLines.length > 0, lines: allLines };
}

module.exports = { loadAgnesConfig, aiBreakAllRows, aiBreakRowsLenient, callAgnes, extractJsonArray, parseLinesArray, partialAlign };
