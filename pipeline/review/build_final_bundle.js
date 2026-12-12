#!/usr/bin/env node
/**
 * build_final_bundle.js —— 成片复检包（2026-11-02）
 *
 * 干什么：成片出好后，把「成片的真实音频」+「成片时间轴字幕」+「上一轮定稿状态」
 * 打包成一个新的审核 job（mode:'final'），传到服务器，群里发链接。用户在手机上
 * 听到的就是成片本身（含 BGM/降噪/句间衔接），并且还能继续改——改完点「再改一版」。
 *
 * 为什么不是只读页：
 *   返工是常态（手机端审核修改 → Agent 出片，可能循环多轮）。只读页在返工时等于
 *   让用户回群里打字描述"第几分钟那个字错了"，效率极低。
 *
 * 关键设计（见 docs/改造清单_2026-11-02.md §5）：
 *   1) 音频抽成 mp3（96k 单声道，253s≈3MB），不传 4K 视频：
 *      Lighthouse 带宽 + 手机流量都不允许，且"服务器只托管不转码"是既定约束。
 *   2) bundle.duration 保持【源片】时长，成片时长放 finalDuration。
 *      页面用 mixKeeps() 以源片坐标算保留段，改错了整页时间轴都会飘。
 *   3) 波形/静音数据沿用源片那份（silence_periods/peaks）：
 *      页面在 mixMode 下 UI 仍是源片坐标，音频在成片坐标，靠 mixToSrc/srcToMix 互转。
 *      换成成片音频算的 peaks 反而与 UI 坐标系错位。
 *   4) 每轮一个新 job（-f1/-f2…），旧 job 标 superseded：
 *      apply_review 的幂等闸门（complete/rendered）是为"出一次片"设计的，
 *      复用同一 job 硬塞返工会把状态语义搞乱。
 *   5) 继承上一轮定稿（3_审核/review_state.json，apply_review 出片时归档的）：
 *      否则第 2 轮打开是初始预选，用户第 1 轮改的全没了。
 *
 * 用法：
 *   node pipeline/review/build_final_bundle.js --ws <剪口播> --video <成片路径> \
 *        [--title "片名"] [--from <上一轮jobId>] [--round N] \
 *        [--upload] [--register] [--server koubo-server] [--dry-run]
 *
 * 退出码：0 成功 · 1 参数/前置错误 · 2 上传失败
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SKILL_DIR = path.resolve(__dirname, '..', '..');
const BGMLIB = require(path.join(SKILL_DIR, 'pipeline', 'bgm', 'bgm_lib.js'));
const SCHEMA_VERSION = 2;          // 与 build_review_bundle / app.js EXPECTED_BUNDLE_SCHEMA 对齐
const APP_VERSION = '1.1.0';
const PAD_SECONDS = 0.2;           // 与 compute_keeps DEFAULTS.padFrames 一致
const AUDIO_KBPS = 96;
const SITE = 'http://127.0.0.1:8793';

// ── 小工具 ────────────────────────────────────────────────
function log(m) { console.log(m); }
function warn(m) { console.warn('⚠️  ' + m); }
function die(m) { console.error('❌ ' + m); process.exit(1); }
function readJSON(p, d) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } }
function writeJSON(p, o) { fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n'); }
function sh(cmd, args, opt) {
  const r = spawnSync(cmd, args, Object.assign({ encoding: 'utf8' }, opt || {}));
  if (r.status !== 0) {
    const msg = `命令失败：${cmd} ${args.join(' ')}\n${(r.stderr || r.stdout || '').slice(-800)}`;
    if (opt && opt.allowFail) { warn(msg.split('\n')[0]); return null; }
    throw new Error(msg);
  }
  return (r.stdout || '').trim();
}
function sha8(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  fs.closeSync(fd);
  return h.digest('hex').slice(0, 8);
}
function ffprobeNum(file, kind) {
  const args = kind === 'dur'
    ? ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file]
    : ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file];
  try {
    const out = sh('ffprobe', args);
    if (kind === 'dur') return parseFloat(out);
    const [w, h] = out.split(',').map(Number);
    return { width: w, height: h };
  } catch (e) { return kind === 'dur' ? null : null; }
}
function isoCst(d) {
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())} ` +
    `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}`;
}

// ── 参数 ──────────────────────────────────────────────────
function parseArgs(argv) {
  const o = {
    ws: '', video: '', title: '', from: '', round: 0,
    upload: false, register: false, server: 'koubo-server',
    out: '', dryRun: false, force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] || '';
    if (a === '--ws') o.ws = next();
    else if (a === '--video') o.video = next();
    else if (a === '--title') o.title = next();
    else if (a === '--from') o.from = next();
    else if (a === '--round') o.round = parseInt(next(), 10) || 0;
    else if (a === '--upload') o.upload = true;
    else if (a === '--register') o.register = true;
    else if (a === '--server') o.server = next();
    else if (a === '--out') o.out = next();
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--force') o.force = true;
    else if (a === '-h' || a === '--help') {
      console.log('用法: node build_final_bundle.js --ws <剪口播> --video <成片> [--title] [--from jobId] [--round N] [--upload] [--register] [--dry-run]');
      process.exit(0);
    } else die(`未知参数：${a}`);
  }
  return o;
}

const LEDGER = path.join(os.homedir(), '.koubo', 'review_jobs.json');

function resolveWs(p) {
  const abs = path.resolve(p);
  if (fs.existsSync(path.join(abs, '3_审核'))) return abs;
  if (fs.existsSync(path.join(abs, '剪口播', '3_审核'))) return path.join(abs, '剪口播');
  return abs;
}

/** 从台账里找这条工作区的 job 记录 */
function ledgerOf(ws) {
  const arr = readJSON(LEDGER, []);
  return (Array.isArray(arr) ? arr : []).filter(x => x && x.localWs === ws);
}

/** 定 parentJobId：--from > 台账里最新的非 final 记录 > 台账最新 */
function pickParent(o, entries) {
  if (o.from) return o.from;
  const base = entries.filter(x => !/-f\d+$/.test(x.jobId));
  const pool = base.length ? base : entries;
  if (!pool.length) return '';
  const sorted = pool.slice().sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return sorted[sorted.length - 1].jobId;
}

function pickRound(o, parentJobId, entries) {
  if (o.round) return o.round;
  const rounds = entries
    .filter(x => x.jobId.startsWith(parentJobId + '-f'))
    .map(x => parseInt(x.jobId.split('-f').pop(), 10))
    .filter(n => Number.isFinite(n));
  return rounds.length ? Math.max(...rounds) + 1 : 1;
}

// ── 主流程 ────────────────────────────────────────────────
function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.ws) die('缺 --ws <剪口播工作区>');
  const ws = resolveWs(o.ws);
  if (!fs.existsSync(path.join(ws, '3_审核'))) die(`不是剪口播工作区：${ws}`);

  // 1) 成片：显式给了就用；否则从 4_发布包 挑最大的视频
  let video = o.video;
  if (!video) {
    const pkg = path.join(ws, '4_发布包');
    if (fs.existsSync(pkg)) {
      const cands = fs.readdirSync(pkg)
        .filter(f => /\.(mp4|mov|m4v)$/i.test(f) && !/封面/.test(f))
        .map(f => path.join(pkg, f))
        .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
      if (cands.length) video = cands[0];
    }
  }
  if (!video || !fs.existsSync(video)) die('找不到成片：用 --video 指定，或先把它放进 4_发布包/');
  log(`🎬 成片：${video}`);

  // 2) 定稿字幕（已是成片时间轴）
  const subsPath = path.join(ws, '3_审核', 'subtitles_final.json');
  const subs = readJSON(subsPath, null);
  if (!subs || !Array.isArray(subs.cues) || !subs.cues.length) die(`缺 ${subsPath}（先跑 final / apply_review）`);
  const srcDuration = Number(subs.duration) || 0;
  if (!srcDuration) die('subtitles_final.json 缺 duration（源片时长）');
  log(`📖 字幕 ${subs.cues.length} 条 · 源片 ${srcDuration.toFixed(2)}s · keeps ${(subs.keeps || []).length} 段`);

  // 3) 一致性审查结论（渲染后由 apply_review 生成）
  const vPath = path.join(ws, '3_审核', '成片一致性审查.json');
  const vRaw = readJSON(vPath, null);
  let verify = null;
  if (vRaw) {
    const bad = vRaw.problems || vRaw.errors || [];
    verify = { ok: vRaw.ok != null ? !!vRaw.ok : bad.length === 0, problems: bad.slice(0, 5) };
    log(`🔎 一致性审查：${verify.ok ? '通过' : '不通过（' + bad.length + ' 项）'}`);
  } else {
    warn('没有 成片一致性审查.json（不是 apply_review 出的片？复检页无法显示校验结论）');
  }

  // 4) 上一轮定稿状态（apply_review 归档）——复检页的继承基础
  const archived = readJSON(path.join(ws, '3_审核', 'review_state.json'), null);
  const errs = readJSON(path.join(ws, '2_分析', 'speech_errors.json'), {}) || {};
  const inheritFrom = archived
    ? 'review_state.json（apply_review 归档）'
    : 'speech_errors.json（无归档，退化）';
  const finalSelected = archived && Array.isArray(archived.finalSelected)
    ? archived.finalSelected.map(Number)
    : (errs.delete_idx || []).map(Number);
  log(`🧬 继承定稿：${finalSelected.length} 个删除词 · 来源 ${inheritFrom}`);
  // 上一轮用户审过的分行优先；旧归档没有该字段时退回成片 cues 的 wordIdxs。
  const finalLineBreaks = (archived && Array.isArray(archived.lineBreaks) && archived.lineBreaks.length)
    ? archived.lineBreaks
    : subs.cues.map(c => (Array.isArray(c.wordIdxs) ? c.wordIdxs : [])).filter(a => a.length);
  log(`📐 继承分行：${finalLineBreaks.length} 行 · 来源 ${(archived && Array.isArray(archived.lineBreaks) && archived.lineBreaks.length) ? '上一轮页面定版' : '成片字幕 cues'}`);

  // 5) job 命名与轮次
  const entries = ledgerOf(ws);
  const parentJobId = pickParent(o, entries);
  if (!parentJobId) die('定不出 parentJobId：用 --from <上一轮jobId> 指定');
  const round = pickRound(o, parentJobId, entries);
  const jobId = `${parentJobId}-f${round}`;
  log(`🆔 jobId=${jobId}（parent=${parentJobId}，第 ${round} 版）`);

  const outDir = o.out ? path.resolve(o.out) : path.join(ws, '3_审核', `bundle_f${round}`);
  if (fs.existsSync(outDir) && !o.force) {
    warn(`输出目录已存在：${outDir}（覆盖，加 --force 可跳过确认）`);
  }
  fs.mkdirSync(path.join(outDir, 'frames'), { recursive: true });

  // 6) 抽成片音频
  const finalMp3 = path.join(outDir, 'final.mp3');
  log('🔊 抽成片音频（单声道 96k）…');
  if (!o.dryRun) {
    const before = fs.statSync(video).size;
    sh('ffmpeg', ['-y', '-loglevel', 'error', '-i', video, '-vn', '-ac', '1', '-ar', '44100',
      '-b:a', '96k', finalMp3]);
    const mb = (fs.statSync(finalMp3).size / 1048576).toFixed(2);
    log(`   final.mp3 ${mb} MB（源成片 ${(before / 1048576).toFixed(0)} MB）`);
    if (fs.statSync(finalMp3).size < 100 * 1024) die('抽出来的音频太小（<100KB），成片可能损坏');
  }
  const finalDuration = o.dryRun ? 0 : (ffprobeNum(finalMp3, 'dur') || 0);
  const res = o.dryRun ? null : ffprobeNum(video, 'res');
  log(`   成片时长 ${finalDuration.toFixed(2)}s${res ? ` · ${res.width}x${res.height}` : ''}`);

  // 7) 源片侧素材（波形/静音/词表）——沿用初剪包那份，页面坐标系才对得上
  const copyIf = (srcs, dest, label) => {
    for (const s of srcs) {
      if (fs.existsSync(s)) { if (!o.dryRun) fs.copyFileSync(s, dest); log(`   ${label} ← ${path.basename(path.dirname(s))}/${path.basename(s)}`); return true; }
    }
    return false;
  };
  if (!o.dryRun) {
    if (!copyIf([path.join(ws, '1_转录', 'subtitles_words.json')], path.join(outDir, 'words.json'), 'words.json')) {
      die('缺 1_转录/subtitles_words.json');
    }
    const gotSil = copyIf([
      path.join(ws, '3_审核', 'silence_periods.json'),
      path.join(ws, '1_转录', 'silence_periods.json'),
    ], path.join(outDir, 'silence_periods.json'), 'silence_periods.json');
    if (!gotSil) writeJSON(path.join(outDir, 'silence_periods.json'), []);
    const gotPk = copyIf([
      path.join(ws, '3_审核', 'peaks.json'),
      path.join(ws, '1_转录', 'peaks.json'),
    ], path.join(outDir, 'peaks.json'), 'peaks.json');
    if (!gotPk) warn('没有 peaks.json，页面首屏会现场解码（较慢）');

    // 封面
    const covSrcs = [path.join(ws, '3_审核', 'draft_cover.jpg'), path.join(ws, '4_发布包', '封面.jpg')];
    for (const c of covSrcs) {
      if (fs.existsSync(c)) {
        fs.copyFileSync(c, path.join(outDir, 'frames', 'cover.jpg'));
        log(`   封面 ← ${path.basename(c)}`);
        break;
      }
    }
  }

  // 8) bundle.json
  const now = new Date();
  // BGM（2026-11-09）：继承上一版实际用的那首（apply_review 归档时写了 bgmUsed）
  const bgmId = String((archived && (archived.bgmUsed || archived.bgm)) || '').trim();
  const bgmTrack = bgmId ? BGMLIB.find(bgmId) : null;
  const finalBgm = {
    selected: bgmTrack ? bgmTrack.id : '',
    volume: bgmTrack ? (bgmTrack.volume || BGMLIB.DEFAULT_VOLUME) : BGMLIB.DEFAULT_VOLUME,
    name: bgmTrack ? bgmTrack.name : '',
  };
  if (bgmTrack) log(`🎵 BGM ${bgmTrack.name}（${bgmTrack.id}）· 从上一版继承`);
  else warn('上一版没有 BGM 记录（老任务），复检页会按出片时随机配');

  // 2026-11-09：封面候选与初审包同口径，统一交给 cover_titles.py 一处裁决。
  // 优先级：飞书「候选标题」列（表格里有就用）→ 封面.json candidates → 按文案规则提炼。
  const coverPick = (() => {
    try {
      const py = fs.existsSync(path.join(SKILL_DIR, '.venv', 'bin', 'python'))
        ? path.join(SKILL_DIR, '.venv', 'bin', 'python') : 'python3';
      const r = spawnSync(py, [
        path.join(SKILL_DIR, 'pipeline', 'render', 'cover_titles.py'), ws, '--json-detail'
      ], { encoding: 'utf8' });
      const j = JSON.parse(String(r.stdout || '{}'));
      const list = Array.isArray(j) ? j : (Array.isArray(j.candidates) ? j.candidates : []);
      return {
        list: list.map(x => String(x).trim()).filter(Boolean).slice(0, 3),
        source: (j && !Array.isArray(j) && j.source) || 'script',
        primary: (j && !Array.isArray(j) && String(j.primary || '').trim()) || '',
      };
    } catch (e) { return { list: [], source: 'script', primary: '' }; }
  })();
  const coverSrcLabel = coverPick.source === 'feishu' ? '飞书「封面文案／候选标题」列'
    : coverPick.source === 'agent' ? '2_分析/封面.json' : '按文案现场生成';
  log(`🖼️  封面候选 ${coverPick.list.length} 条（来源：${coverSrcLabel}）`);
  if (coverPick.source !== 'feishu') {
    warn('⚠️ 飞书「封面文案」「候选标题」两列都为空：封面标题由接片模型现场编写，质量不保证；写稿入库时请补齐');
  }

  const bundle = {
    schemaVersion: SCHEMA_VERSION,
    bundleSchema: SCHEMA_VERSION,
    createdBy: `build_final_bundle@${APP_VERSION}`,
    mode: 'final',                       // ← 页面据此进「成片复检」模式
    jobId,
    jobToken: crypto.randomBytes(24).toString('base64url'),
    parentJobId,
    round,
    videoName: path.basename(video).replace(/\.[^.]+$/, ''),
    title: o.title || (readJSON(path.join(ws, '1_转录', 'feishu_script.json'), {}) || {}).title || '',
    // ⚠️ duration 必须是【源片】时长：页面用它在源片坐标里算 keeps
    duration: +srcDuration.toFixed(3),
    finalDuration: +finalDuration.toFixed(3),
    finalSha: o.dryRun ? '' : sha8(video),
    finalMtime: fs.statSync(video).mtime.toISOString(),
    verify,
    // 与 build_review_bundle 同口径：'feishu' | 'local' | 'asr-only'（页面按这个值显示「文稿」与告警）
    scriptSource: (() => {
      const p = path.join(ws, '1_转录', 'feishu_script.json');
      if (!fs.existsSync(p)) return 'asr-only';
      try { const f = JSON.parse(fs.readFileSync(p, 'utf8')); return f && f.source === 'local' ? 'local' : 'feishu'; }
      catch (e) { return 'feishu'; }
    })(),
    createdAt: isoCst(now),
    audio: {
      file: 'final.mp3',
      bitrate: AUDIO_KBPS,
      bytes: o.dryRun ? 0 : fs.statSync(finalMp3).size,
      channels: 1,
      sampleRate: 44100,
    },
    counts: {
      words: (readJSON(path.join(ws, '1_转录', 'subtitles_words.json'), []) || []).filter(w => !w.isGap).length,
      cues: subs.cues.length,
      deletedWordIdx: finalSelected.length,
    },
    // 2026-11-09：复检页也要能改封面文案，所以把当前文案带进 bundle 供页面预填
    // 2026-11-09：封面候选（页面给三个可点的标题）。统一由上方 coverPick 从
    // cover_titles.py --json-detail 取回：飞书「候选标题」列优先，表格里没有才按文案生成。
    coverCandidates: coverPick.list,
    coverCandidatesSource: coverPick.source,
    // 2026-11-12：与初审包同口径，主推由 cover_titles.py 裁决（飞书「封面文案」优先）
    coverTitle: coverPick.primary || coverPick.list[0] || (() => { try { return JSON.parse(fs.readFileSync(path.join(ws, '2_分析', '封面.json'), 'utf8')).title || ''; } catch (e) { return ''; } })(),
    frames: fs.existsSync(path.join(outDir, 'frames', 'cover.jpg')) ? { cover: 'cover.jpg' } : {},
    initial: {
      deletedWordIdx: finalSelected,
      keptGaps: (archived && archived.keptGaps) || [],
      manualCuts: (archived && archived.manualCuts) || [],
      edgeOverrides: (archived && archived.edgeOverrides) || [],
      corrections: (archived && archived.corrections) || {},
      subtitleCues: subs.cues,
      // 2026-11-11：复检页也要按行展示成片字幕，且继承上一轮页面定版断点。
      // 第 2 轮用户还能继续合并/拆分行，改完写回 state.lineBreaks 再出下一版。
      subtitleLineBreaks: finalLineBreaks,
      subtitleInfo: {
        lineCount: subs.cues.length,
        lineBreakSource: subs.lineBreakSource || null,
        maxLineLen: subs.cues.reduce((m, c) => Math.max(m, [...String(c.text || '')].length), 0),
        maxLen: 16,
        basis: subs.subBasis || null,
      },
      keeps: subs.keeps || [],
      alignCoverage: subs.alignCoverage != null ? subs.alignCoverage : null,
      cutOpts: { lookBack: 0.6, padStart: PAD_SECONDS, padEnd: PAD_SECONDS, minInternalSilence: 0.2 },
    },
    // BGM（2026-11-09）：复检页也要能换配乐，所以把上一版实际用的那首带过来。
    // 不继承的话，第 2 轮打开页面会显示"没选配乐"，用户一改就换了另一首（明明只想改句话）。
    bgm: finalBgm,
    renderOptions: { aspect: '9:16', resolution: '4K', codec: 'hevc', fps: 30 },
  };

  // 9) review_state.json（继承上一轮，rev 归零重新计）
  const state = {
    schemaVersion: SCHEMA_VERSION,
    jobId,
    rev: 0,
    updatedAt: isoCst(now),
    finalSelected: finalSelected,
    keptGaps: (archived && archived.keptGaps) || [],
    manualCuts: (archived && archived.manualCuts) || [],
    edgeOverrides: (archived && archived.edgeOverrides) || [],
    opts: (archived && archived.opts) || { padStart: PAD_SECONDS, padEnd: PAD_SECONDS },
    corrections: (archived && archived.corrections) || {},
    finalCuts: null,          // 重新算：本轮的 cuts 由本轮的 keeps 决定
    lastPos: 0,
    lineBreaks: finalLineBreaks,   // 2026-11-11：复检页继续审分行，改了下一版出片沿用
    bgm: finalBgm.selected,   // 复检页据此高亮当前配乐；改了就重出一版
    done: false,
    complete: false,
    completedAt: null,
    mode: 'final',
    round,
    approved: false,
  };

  if (!o.dryRun) {
    writeJSON(path.join(outDir, 'bundle.json'), bundle);
    writeJSON(path.join(outDir, 'review_state.json'), state);
    const total = fs.readdirSync(outDir, { recursive: true })
      .map(f => { try { return fs.statSync(path.join(outDir, f)).size; } catch (e) { return 0; } })
      .reduce((a, b) => a + b, 0);
    log(`📦 包体积 ${(total / 1048576).toFixed(2)} MB → ${outDir}`);
  }

  const url = `${SITE}/r/${jobId}/?k=${bundle.jobToken}`;
  log(`🔗 ${url}`);
  bundle._url = url;

  if (o.dryRun) { log('（--dry-run：未上传）'); return; }

  // 10) 上传 + 登记
  if (o.upload) uploadBundle({ o, ws, outDir, jobId, bundle, url });
  else log('（未加 --upload，只生成本地包）');
}

function uploadBundle({ o, ws, outDir, jobId, bundle, url }) {
  const remote = o.server;
  const incoming = `/opt/koubo-review/data/incoming/${jobId}/`;
  const jobs = `/opt/koubo-review/data/jobs/${jobId}/`;
  log(`\n🚚 上传到 ${remote} …`);
  try {
    sh('rsync', ['-az', '--partial', '--delete', `${outDir}/`, `${remote}:${incoming}`], { stdio: 'inherit' });
    sh('ssh', [remote, `mkdir -p /opt/koubo-review/data/jobs && rm -rf ${jobs} && mv ${incoming} ${jobs}`],
      { stdio: 'inherit' });
  } catch (e) {
    console.error(`❌ 上传失败：${(e.message || '').split('\n')[0]}`);
    process.exit(2);
  }
  log(`✅ 已落盘 ${jobs}`);

  // 台账：新记录 + 把上一轮标 superseded
  try {
    fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
    const arr = Array.isArray(readJSON(LEDGER, [])) ? readJSON(LEDGER, []) : [];
    const i = arr.findIndex(x => x.jobId === jobId);
    const parent = arr.find(x => x.jobId === bundle.parentJobId) || {};
    const rec = {
      jobId, localWs: ws, videoName: bundle.videoName, url,
      // 2026-11-09：复检页「再改一版」是拿 -fN 这个 jobId 去领活的，watcher 靠台账找源视频。
      // 只写 videoName 的话它是"成片_xxx_4K"，源视频根本找不到 → resolveVideo 返回 null →
      // 页面报 no-video，重出直接失败。把父任务的源视频和渲染方式继承过来。
      video: parent.video || null,
      sourceVideoName: parent.videoName || null,
      render: parent.render || null,
      createdAt: isoCst(new Date()), status: 'final_round',
      round: bundle.round, finalSha: bundle.finalSha, parentJobId: bundle.parentJobId,
      renderedAt: null, outputDir: null,
    };
    if (i >= 0) arr[i] = Object.assign(arr[i], rec); else arr.push(rec);
    for (const x of arr) {
      if (x.jobId === bundle.parentJobId) x.superseded = true;
      if (x.parentJobId === bundle.parentJobId && x.jobId !== jobId) x.superseded = true;
    }
    writeJSON(LEDGER, arr);
    log(`📒 ledger 已登记（第 ${bundle.round} 版）`);
  } catch (e) {
    warn(`ledger 写入失败（不影响上传）：${e.message}`);
  }

  if (o.register) registerOnServer({ jobId });
  log(`🔗 ${url}`);
}

function registerOnServer({ jobId }) {
  const tokenFile = path.join(os.homedir(), '.koubo', 'koubo_admin_token');
  let token = process.env.KOUBO_ADMIN_TOKEN || '';
  if (!token && fs.existsSync(tokenFile)) token = fs.readFileSync(tokenFile, 'utf8').trim();
  if (!token) { warn('没有 admin token，跳过服务器登记（页面仍可打开，但不出现在任务列表）'); return; }
  try {
    const out = sh('curl', ['-sS', '-X', 'POST', `${SITE}/api/jobs?k=${encodeURIComponent(token)}`,
      '-H', 'Content-Type: application/json', '-d', JSON.stringify({ jobId })]);
    if (/"ok"\s*:\s*true/.test(out)) log('🗂  服务器已登记');
    else warn(`服务器登记返回异常：${String(out).slice(0, 200)}`);
  } catch (e) {
    warn(`服务器登记失败：${(e.message || '').split('\n')[0]}`);
  }
}

main();
