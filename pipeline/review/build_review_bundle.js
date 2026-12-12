#!/usr/bin/env node
/**
 * M1 · 审核包生成器（generate_review_bundle.js）
 *
 * 把一个「已跑完 analysis + Agent 初剪」的剪口播工作区，打包成移动端审核包（review bundle），
 * 目录与字段严格对齐需求文档 §4.1 / §4.2。
 *
 * 用法：
 *   node build_review_bundle.js --ws <剪口播工作区> [选项]
 *
 * 选项：
 *   --out <dir>         打包输出目录（默认 <ws>/3_审核/bundle），已存在则先清空同名 job 目录
 *   --title "标题"      视频标题（默认取视频名）
 *   --slug "xxx"        覆盖 job_id 的 slug 段
 *   --aspect/--resolution/--codec/--fps   渲染参数，默认 9:16 / 4K / hevc / 30
 *   --no-export         不自动调用 export_final_subtitles.js（缺 subtitles_final.json 时直接报错）
 *   --video <路径>      封面/抽帧用的源视频（默认自动找 <工作区>/素材/<视频名>.mp4|mov，
 *                       再 ~/Movies/原片/；传了但路径不存在会自动回退，不会静默丢封面）
 *   --no-cover          跳过封面（页面不显示封面图，其余不受影响）
 *   --frames-max <n>    删除段小图上限，**默认 0 = 不生成**（2026-10-29 用户反馈没必要）
 *   --upload            打包后上传到服务器（rsync → incoming → mv jobs）
 *   --server <别名>     上传用的 ssh 别名，默认 koubo-server
 *   --bgm <id>          指定默认 BGM（曲库 id，见 bgm/library.json）；不给就随机挑一条
 *   --register          上传后调 POST /api/jobs 登记（读 ~/.koubo/koubo_admin_token）
 *   --dry-run           只做校验与计划输出，不写文件
 *
 * 设计原则：
 *   1) 音频转码 / 静音检测 / 波形包络 一律复用现役实现（generate_review.js 及其产物），
 *      本脚本不复制那套 dB 自适应阈值 + 能量回收 + 字边界钳位的算法。
 *   2) 已经有 3_审核/silence_periods.json、peaks.json 就直接用（它们是同一套算法对同一段音频算的），
 *      只有缺失时才现场调用 generate_review.js 生成到临时目录再取用。
 *   3) bundle.json 之后只由服务器读，不再改动；页面状态落 review_state.json。
 *   4) 2026-11-11 分行前置：这里是「字幕基准」的唯一裁决点——下发的 cues 必须是
 *      KOUBO_SUB_BASIS=review 且每条带 wordIdxs，否则按定版文本重导一次。
 *      审核页据此逐行展示／编辑分行，出片按 review_state.lineBreaks 原样执行。
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const SKILL_DIR = path.resolve(__dirname, '..', '..');
const BUILD_COVER = path.join(SKILL_DIR, 'pipeline', 'render', 'build_cover.py');
const PY_BIN_Q = () => {
  const v = path.join(SKILL_DIR, '.venv', 'bin', 'python');
  return fs.existsSync(v) ? v : 'python3';
};
const GEN_REVIEW = path.join(SKILL_DIR, 'transcribe', 'scripts', 'generate_review.js');
const EXPORT_SUBS = path.join(SKILL_DIR, 'transcribe', 'scripts', 'export_final_subtitles.js');
const BGM = require(path.join(SKILL_DIR, 'pipeline', 'bgm', 'bgm_lib.js'));

const SCHEMA_VERSION = 2;
const FPS = 30;
// 句头/句尾余量：必须与管线 compute_keeps.js 的 DEFAULTS.padFrames 一致（0.2s，约 6 帧），
// 否则页面预览的成片时长会与 export_final_subtitles.js 实际导出的不符。
const PAD_SECONDS = 0.2;
const AUDIO_KBPS = 96;
const AUDIO_KBPS_LONG = 64; // 超过 10 分钟降码率
const LONG_THRESHOLD = 600;

// ── 参数解析 ──────────────────────────────────────────────
function parseArgs(argv) {
  const o = {
    out: null, title: null, slug: null,
    aspect: '9:16', resolution: '4K', codec: 'hevc', fps: FPS,
    noExport: false, upload: false, register: false, server: 'koubo-server', dryRun: false,
    video: null, noFrames: false, framesMax: 0, bgm: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) die(`参数 ${a} 缺少值`);
      return v;
    };
    switch (a) {
      case '--ws': o.ws = next(); break;
      case '--out': o.out = next(); break;
      case '--title': o.title = next(); break;
      case '--slug': o.slug = next(); break;
      case '--aspect': o.aspect = next(); break;
      case '--resolution': o.resolution = next(); break;
      case '--codec': o.codec = next(); break;
      case '--fps': o.fps = parseInt(next(), 10) || FPS; break;
      case '--no-export': o.noExport = true; break;
      case '--video': o.video = path.resolve(next()); break;
      case '--no-frames': case '--no-cover': o.noFrames = true; break;
      case '--frames-max': o.framesMax = Math.max(0, parseInt(next(), 10) || 0); break;
      case '--upload': o.upload = true; break;
      case '--register': o.register = true; break;
      case '--server': o.server = next(); break;
      case '--bgm': o.bgm = next(); break;
      case '--dry-run': o.dryRun = true; break;
      case '-h': case '--help': usage(0); break;
      default: die(`未知参数: ${a}`);
    }
  }
  if (!o.ws) usage(1);
  o.ws = path.resolve(o.ws);
  return o;
}

function usage(code) {
  const head = fs.readFileSync(__filename, 'utf8').split('*/')[0];
  console.log(head.replace(/^\/\*\*?/, '').replace(/^\s*\* ?/gm, '').trim());
  process.exit(code);
}

function die(msg) {
  console.error(`❌ ${msg}`);
  process.exit(1);
}
function warn(msg) { console.error(`⚠️  ${msg}`); }
function log(msg) { console.log(msg); }

function readJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; }
}
function writeJSON(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n');
}

// ── 小工具 ────────────────────────────────────────────────
function sh(cmd, args, opts) {
  return execFileSync(cmd, args, Object.assign({ encoding: 'utf8', maxBuffer: 1 << 28 }, opts || {}));
}

function ffprobeDuration(file) {
  try {
    const out = sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
    return parseFloat(out.trim()) || 0;
  } catch (e) {
    warn(`ffprobe 读取时长失败：${e.message.split('\n')[0]}`);
    return 0;
  }
}

/** 视频名 → URL 安全 slug；纯中文退化为 tt<hash4>（§4.1） */
function toSlug(videoName, forced) {
  if (forced) return forced.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  const base = path.basename(String(videoName || 'video')).replace(/\.[A-Za-z0-9]{1,6}$/, '');
  let s = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  if (!/[a-z0-9]/.test(s)) {
    s = 'tt' + crypto.createHash('sha1').update(base).digest('hex').slice(0, 4);
  }
  return s;
}

function tsCompact(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}`;
}

/** 带 +08:00 偏移的 ISO 时间（本机时区即 +08:00，这里强制写死更稳） */
function isoCst(d) {
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}T` +
    `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}+08:00`;
}

// ── 主流程 ────────────────────────────────────────────────
function main() {
  const o = parseArgs(process.argv);
  const ws = o.ws;

  // 1) 输入校验
  const wordsPath = path.join(ws, '1_转录', 'subtitles_words.json');
  if (!fs.existsSync(wordsPath)) die(`找不到 ${wordsPath}（--ws 指向的应是 <输出根>/<时间戳>_<视频名>/剪口播/）`);
  const words = readJSON(wordsPath, null);
  if (!Array.isArray(words) || !words.length) die('subtitles_words.json 不是非空数组');

  const analyzer = path.join(ws, '2_分析', 'auto_selected.json');
  const errsPath = path.join(ws, '2_分析', 'speech_errors.json');
  const autoSelected = readJSON(analyzer, []);
  const errs = readJSON(errsPath, {}) || {};
  if (!Array.isArray(autoSelected)) warn('2_分析/auto_selected.json 不是数组，按空处理');

  // 2) 音频源：3_审核/audio.mp3 优先（管线标准产物），退回 1_转录/audio.mp3
  const srcCandidates = [
    path.join(ws, '3_审核', 'audio.mp3'),
    path.join(ws, '1_转录', 'audio.mp3'),
  ];
  const audioSrc = srcCandidates.find(p => fs.existsSync(p));
  if (!audioSrc) die('找不到音频：3_审核/audio.mp3 与 1_转录/audio.mp3 都不存在');

  const videoName = path.basename(path.dirname(ws)).replace(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}_/, '');
  const now = new Date();
  const slug = toSlug(o.slug || videoName, o.slug);
  const jobId = `${slug}_${tsCompact(now)}_${crypto.randomBytes(4).toString('hex').slice(0, 6)}`;
  if (!/^[a-z0-9][a-z0-9_-]{7,63}$/.test(jobId)) die(`生成的 jobId 不合规：${jobId}`);

  const duration = ffprobeDuration(audioSrc);
  if (!duration) die(`无法读取音频时长：${audioSrc}`);

  const bundleRoot = o.out ? path.resolve(o.out) : path.join(ws, '3_审核', 'bundle');
  const outDir = path.join(bundleRoot, jobId);

  log(`📦 打包开始`);
  log(`   工作区 : ${ws}`);
  log(`   视频名 : ${videoName}`);
  log(`   jobId  : ${jobId}`);
  log(`   时长   : ${duration.toFixed(1)}s`);
  log(`   输出   : ${outDir}`);

  if (o.dryRun) {
    log('\n(--dry-run：仅校验，不写文件)');
    log(`   音频源      : ${audioSrc}`);
    log(`   词元素      : ${words.length}（字 ${words.filter(w => !w.isGap).length} / 静音 ${words.filter(w => w.isGap).length}）`);
    log(`   AI 预删词   : ${autoSelected.length}；整句删 ${(errs.delete_sentences || []).length}；删词 ${(errs.delete_idx || []).length}`);
    const bgmCount = BGM.loadLibrary().tracks.filter(t => BGM.fileOf(t)).length;
    log(`   BGM 曲库    : ${bgmCount} 首可用${o.bgm ? `（指定 ${o.bgm}）` : '（默认随机挑）'}`);
    return;
  }

  fs.mkdirSync(outDir, { recursive: true });

  // 3) 音频：统一转 96 kbps（>10min 降 64 kbps）单声道 44.1 kHz
  const kbps = duration > LONG_THRESHOLD ? AUDIO_KBPS_LONG : AUDIO_KBPS;
  const audioOut = path.join(outDir, 'audio.mp3');
  sh('ffmpeg', ['-y', '-loglevel', 'error', '-i', audioSrc,
    '-ac', '1', '-ar', '44100', '-b:a', `${kbps}k`, '-map_metadata', '-1', audioOut]);
  const audioBytes = fs.statSync(audioOut).size;
  const budget = duration * 12 * 1024 * 1.1; // §5.1 验收：≤ 时长×12KB/s + 10%
  log(`🔊 audio.mp3  ${(audioBytes / 1048576).toFixed(2)} MB @ ${kbps}k 单声道` +
    (audioBytes > budget ? `（⚠️ 超预算 ${((audioBytes / budget - 1) * 100).toFixed(0)}%）` : ''));

  // 4) words.json
  // 2026-11-10：写「已按飞书文案校正过」的词表，而不是原样复制识别稿。
  // 用户在审核页看到的就是这份文本，成片字幕也取自同一份词表——两边必须同源。
  // （实测：识别稿「劲壮」、文案「劲仗」，script_corrections 早已改成「仗」，
  //   但页面显示的还是「壮」，她以为要手改，其实成片本来就对——这种错位必须消除。）
  {
    const corrMap = (readJSON(path.join(ws, '1_转录', 'script_corrections.json'), {}) || {}).corrections || {};
    let applied = 0;
    const viewWords = words.map((w, i) => {
      const fix = corrMap[String(i)];
      if (fix == null || fix === w.text) return w;
      applied++;
      return Object.assign({}, w, { text: String(fix) });
    });
    fs.writeFileSync(path.join(outDir, 'words.json'), JSON.stringify(viewWords));
    log(`📝 words.json  ${viewWords.length} 个元素${applied ? `（已应用 ${applied} 处文案校正，页面所见=成片字幕）` : ''}`);
  }

  // 5) silence_periods.json / peaks.json：优先复用 3_审核 现成产物，缺失才现场算
  const silenceSrc = path.join(ws, '3_审核', 'silence_periods.json');
  const peaksSrc = path.join(ws, '3_审核', 'peaks.json');
  let silence = null;
  let peaks = null;
  let needGenerate = false;

  if (fs.existsSync(silenceSrc)) {
    silence = readJSON(silenceSrc, null);
    if (!Array.isArray(silence)) { warn('3_审核/silence_periods.json 格式异常，改为现场生成'); silence = null; needGenerate = true; }
  } else needGenerate = true;

  if (fs.existsSync(peaksSrc)) {
    const pk = readJSON(peaksSrc, null);
    if (pk && Array.isArray(pk.peaks) && pk.peaks.length && Math.abs((pk.duration || 0) - duration) < 1) peaks = pk;
    else warn('3_审核/peaks.json 与当前音频时长不符或格式异常，改为现场生成');
  }
  if (!peaks) needGenerate = true;

  if (needGenerate) {
    log('🧮 现场生成 silence_periods / peaks（复用 generate_review.js）…');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'koubo-bundle-'));
    try {
      // generate_review.js <words> <auto_selected> <audio> <outDir>
      sh(process.execPath, [GEN_REVIEW, wordsPath, analyzer, audioOut, tmp], { stdio: 'pipe' });
      if (!silence) {
        silence = readJSON(path.join(tmp, 'silence_periods.json'), []);
        if (!Array.isArray(silence)) silence = [];
      }
      if (!peaks) {
        const pk = readJSON(path.join(tmp, 'peaks.json'), null);
        if (pk && Array.isArray(pk.peaks) && pk.peaks.length) peaks = pk;
      }
    } catch (e) {
      warn(`generate_review.js 执行失败：${(e.message || '').split('\n')[0]}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  if (!Array.isArray(silence)) silence = [];
  if (!peaks) {
    warn('peaks 生成失败，页面将退回实时解码（首屏会变慢）');
    peaks = { duration, sampleRate: 8000, peaks: [] };
  }
  writeJSON(path.join(outDir, 'silence_periods.json'), silence);
  writeJSON(path.join(outDir, 'peaks.json'), peaks);
  log(`🔕 silence_periods.json  ${silence.length} 段   📈 peaks.json  ${peaks.peaks.length} 点`);

  // 6) subtitles_final.json（keeps + cues + 分行）
  // 2026-11-11 分行前置：审核页要展示「成片字幕怎么换行」，所以下发到 bundle 的 cues
  // 必须与审核页同一个文本基准（她看到的 words.json + 初始删除集），不能是飞书文案基准。
  // 判据用 export 落盘的 subBasis 字段，缺或 = auto 一律按 review 基准重导一次。
  // 唯一裁决点放在这里：手动跑 SKILL.md 命令 / A 分支 headless / 重新打包，都走同一条路。
  const finalPath = path.join(ws, '3_审核', 'subtitles_final.json');
  let final = fs.existsSync(finalPath) ? readJSON(finalPath, null) : null;
  const needReexport = !final || final.subBasis !== 'review'
    || !Array.isArray(final.cues) || !final.cues.length
    || !final.cues.every(c => Array.isArray(c.wordIdxs));
  if (needReexport) {
    if (o.noExport && final) {
      warn('subtitles_final.json 不是定版基准/缺 wordIdxs，但指定了 --no-export；审核页分行预览会降级');
    } else {
      if (o.noExport) die('缺少 3_审核/subtitles_final.json，且指定了 --no-export（请先跑 export_final_subtitles.js）');
      // 新一轮审核包不能用上一轮的页面定版断点（会串味），留档后移走
      const pageBreaks = path.join(ws, '3_审核', '页面断句定版.json');
      if (fs.existsSync(pageBreaks)) {
        try { fs.renameSync(pageBreaks, pageBreaks.replace(/\.json$/, '.prev.json')); } catch (e) { /* 不阻塞 */ }
        log('🧹 已移走上一轮的页面定版断点（本轮重新按 Agent 语义断句）');
      }
      log('📄 按「审核页定版文本」基准重导字幕分行（KOUBO_SUB_BASIS=review）…');
      try {
        sh(process.execPath, [EXPORT_SUBS, ws], {
          stdio: 'pipe',
          env: Object.assign({}, process.env, { KOUBO_SUB_BASIS: 'review' }),
        });
      } catch (e) {
        const msg = (e.stderr || e.message || '').toString().split('\n').slice(-4).join(' ');
        die(`export_final_subtitles.js 失败：${msg}`);
      }
      final = readJSON(finalPath, null);
    }
  } else {
    log(`📄 复用已按定版文本基准导出的字幕（${final.cues.length} 行）`);
  }
  if (!final) die('subtitles_final.json 解析失败');
  const keeps = Array.isArray(final.keeps) ? final.keeps : [];
  const cues = Array.isArray(final.cues) ? final.cues : [];
  if (!keeps.length) warn('subtitles_final.json 的 keeps 为空，页面初始预览将是全片保留');
  // 初始断点 = 每行覆盖的 words.json 原词下标；用户在审核页合并/拆分行后写回 review_state.lineBreaks
  const subtitleLineBreaks = cues
    .map(c => Array.isArray(c.wordIdxs) ? c.wordIdxs : [])
    .filter(a => a.length);
  const maxLineLen = cues.reduce((m, c) => Math.max(m, [...String(c.text || '')].length), 0);
  log(`✂️  keeps ${keeps.length} 段 / 分行 ${cues.length} 行（断点源 ${final.lineBreakSource || '?'}，最长 ${maxLineLen} 字，字幕源 ${final.script_source || 'unknown'}）`);
  // 2026-11-11：断句降级不能静默——审核页让用户逐行审分行，她有权知道这版是不是 Agent 语义断的。
  if (final.lineBreakDegraded) {
    warn(`⚠️ 本条断句已降级（断点源 ${final.lineBreakSource}）：Agent 的 2_分析/字幕断句.json 没生效，`
      + `现在这 ${cues.length} 行是按${final.lineBreakSource === 'asr' ? '字间隙' : '文案标点'}机械切的。`
      + '先跑 `node pipeline/cut/validate_decisions.js "<工作区>/剪口播"` 看断句与文案的字差；'
      + '差得多就让 Agent 重写断句，差不多的可以先在审核页手动断/并。');
  }
  if (!subtitleLineBreaks.length) warn('cues 缺 wordIdxs：审核页分行预览会退回按时间码估算，且出片无法沿用页面定版');

  // 7) bundle.json
  const deletedWordIdx = Array.from(new Set([
    ...(Array.isArray(autoSelected) ? autoSelected : []),
    ...((errs && errs.delete_idx) || []),
  ].map(Number))).sort((a, b) => a - b);
  const deletedSentenceIdx = Array.isArray(errs && errs.delete_sentences) ? errs.delete_sentences.slice() : [];

  // 7.1) 一致性校验（2026-11-10 事故后新增）：页面按 deletedWordIdx 画删除线、
  // 按 computeKeeps() 拼播放音频；两份结果一旦漂移就会出现「划掉了却还在播」。
  // 把静默漂移变成可见告警 + 落盘，供页面/QC 拦截。
  const deletedButKept = [];
  for (const wi of deletedWordIdx) {
    const w = words[Number(wi)];
    if (!w || w.isGap) continue;
    const mid = ((Number(w.start) || 0) + (Number(w.end) || 0)) / 2;
    // 中点深入某个 keep 段 0.05s 以上才算「被保留」（给边界吸附留容差）
    if (keeps.some(k => mid > k.start + 0.05 && mid < k.end - 0.05)) {
      deletedButKept.push({ idx: Number(wi), text: w.text || '',
        start: +(Number(w.start) || 0).toFixed(2), end: +(Number(w.end) || 0).toFixed(2) });
    }
  }
  if (deletedButKept.length) {
    warn(`${deletedButKept.length} 个已标删的词仍落在 keeps 保留区（页面会画删除线、音频却还在播）：`
      + deletedButKept.slice(0, 12).map(x => `#${x.idx}「${x.text}」@${x.start}s`).join('、')
      + (deletedButKept.length > 12 ? ' …' : '')
      + '\n   改法：核对 2_分析/speech_errors.json 的 delete_idx 是否填成了后一遍 / 中间漏字，改完重跑 export_final_subtitles.js 再打包。');
  }

  const feishuScript = path.join(ws, '1_转录', 'feishu_script.json');
  // 2026-11-19：文案可能是本地文件夹兜底找到的（feishu_script.json 的 source:'local'），
  // 页面据此显示「文稿：本地文案」，别再把本地稿子报成飞书原文。
  let scriptSource = 'asr-only';
  if (fs.existsSync(feishuScript)) {
    try {
      const _f = JSON.parse(fs.readFileSync(feishuScript, 'utf8'));
      scriptSource = _f && _f.source === 'local' ? 'local' : 'feishu';
    } catch (e) { scriptSource = 'feishu'; }
  }

  // 7.5) 封面（优先用渲染好的「带标题封面」；删除段小图默认不生成）
  // 2026-11-12 修：源视频定位改成「显式 --video → 路径失效则自动回退到 <工作区>/素材/」。
  // 收件站 A 分支的源视频会被 run_cut.sh 剪切到 <工作区>/素材/，headless 里若把 --video
  // 填成收件站原路径（已不存在），旧逻辑会静默放弃封面 → frames.cover=null → 审核页
  // 左上角没图，连「改封面标题」的唯一入口也一起消失。现在不允许静默丢失。
  let videoPath = o.video || null;
  if (videoPath && !fs.existsSync(videoPath)) {
    warn(`--video 指向的文件不存在（${videoPath}），自动回退到工作区素材目录查找`);
    videoPath = null;
  }
  if (!videoPath) videoPath = resolveSourceVideo(ws, videoName);
  if (!o.noFrames && !videoPath) {
    warn('找不到源视频：本包不会带封面图。用 --video 指向 <工作区>/素材/<视频名>.mp4 后重打包');
  }

  // 封面候选统一交给 cover_titles.py 一处裁决（2026-11-09 定）：
  // 飞书「候选标题」列 → 2_分析/封面.json candidates → 按文案现场提炼。
  // 2026-11-12：提前到这里算，好让封面图上叠的字与页面输入框同源。
  const coverPick = (() => {
    try {
      const r = spawnSync(PY_BIN_Q(), [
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

  // 页面「封面文案」输入框预填的就是这个值；封面图上叠的字必须也是它。
  // 旧逻辑把 --title <片名> 传给 build_cover.py（常 >14 字、第三人称转述），
  // 结果图上写片名、框里写封面文案，用户改标题时看到的是两张皮。
  // 2026-11-12：主推由 cover_titles.py 裁决（飞书「封面文案」优先），
  // 让封面图上叠的字 = 页面输入框预填 = 候选第一条，三处同源。
  const coverTitle = coverPick.primary || coverPick.list[0] || (() => {
    try { return JSON.parse(fs.readFileSync(path.join(ws, '2_分析', '封面.json'), 'utf8')).title || ''; }
    catch (e) { return ''; }
  })() || o.title || videoName;

  const cover = o.noFrames
    ? { file: null, source: 'skipped' }
    : buildCover({ ws, outDir, title: coverTitle, video: videoPath });
  const segItems = (!o.noFrames && o.framesMax > 0)
    ? buildSegmentFrames({ outDir, video: videoPath, words, deletedWordIdx, max: o.framesMax })
    : [];
  const frames = { cover: cover.file, coverSource: cover.source, items: segItems };
  if (!o.noFrames && !cover.file) warn('⚠️ 本审核包没有封面图（左上角会缺图）；页面仍可改封面标题');

  // 7.75) 边界审查（Agent 兜底，2026-10-31）：脚本筛风险边界（吞词碎片/起音提前/
  // 尾音残留/保留区吞词）→ Agent 听审写 decisions → 并入 initial.edgeOverrides。
  // Agent 未过审时 bundle 照常出（audit 生成任务书，Agent 下次补），不阻塞。
  let boundaryOverrides = [];
  try {
    const BA = require(path.resolve(__dirname, '../../transcribe/scripts/gen_boundary_audit.js'));
    BA.run(ws, deletedWordIdx.concat(deletedSentenceIdx));
    const auditDir = path.join(ws, '2_分析', '边界审查');
    const decFile = path.join(auditDir, 'decisions.json');
    const manFile = path.join(auditDir, 'manifest.json');
    if (fs.existsSync(manFile) && fs.existsSync(decFile)) {
      const man = JSON.parse(fs.readFileSync(manFile, 'utf8'));
      const dec = JSON.parse(fs.readFileSync(decFile, 'utf8'));
      if (man.version && dec.version === man.version) {
        for (const d of dec.decisions || []) {
          const c = (man.cases || []).find(x => x.case === d.case);
          if (!c) continue;
          if (d.action === 'extendCut' && d.start != null && d.end != null)
            boundaryOverrides.push({ origCenter: c.cut.center, start: +d.start, end: +d.end, reason: String(d.reason || 'agent边界审查').slice(0, 60) });
        }
        log(`🎧 边界审查：${(man.cases || []).length} 案已审，采纳 ${boundaryOverrides.length} 条边界修正`);
      } else warn('边界审查 decisions 版本与 manifest 不匹配，忽略（重跑审查后重新打包）');
    } else if (fs.existsSync(manFile)) {
      const man = JSON.parse(fs.readFileSync(manFile, 'utf8'));
      if ((man.cases || []).length) warn(`边界审查 ${(man.cases || []).length} 案待 Agent 听审（${auditDir}/AGENT任务.md）——本次包未含边界修正`);
    }
  } catch (e) { warn('边界审查失败（不影响打包）: ' + e.message); }

  // 7.8) 实测语音段（自适应阈值，2026-10-31）：随 bundle 下发给审核页实时重算 keeps 用。
  // silence_periods 的静音终点偏晚（下一保留词的软起音被算进静音），页面需要实测语音图
  // 做「删除段末端校正」（compute_keeps 1.8），否则静音删除段的后一个字在预览里重播。
  let speechDetect = null;
  try {
    const SD = require(path.resolve(__dirname, '../../transcribe/scripts/lib/speech_detect.js'));
    speechDetect = SD.detectSpeechSegments(path.join(ws, '1_转录', 'audio.mp3'), silence, duration);
    if (speechDetect) log(`   实测语音段 ${speechDetect.speechSegments.length} 个（自适应阈值 ${speechDetect.threshold}dB）`);
  } catch (e) { warn('speech_detect 失败（页面将用 silence_periods 推导）: ' + e.message); }

  // 7.9) BGM（2026-11-09）：默认随机挑一条（避开最近用过的 3 条），页面可改成指定曲目。
  //      这里只决定「默认值」，真正用哪首以 review_state.bgm 为准（apply_review 读它）。
  const bgmPick = (() => {
    if (o.bgm) {
      const r = BGM.resolveChoice(o.bgm);
      if (r.reason === 'page') return r;
      warn(`--bgm ${o.bgm} 不在曲库里（或文件缺失），改为随机`);
      return r;
    }
    const t = BGM.pickRandom();
    if (!t) return { id: null, track: null, file: null, volume: BGM.DEFAULT_VOLUME, reason: 'empty-library' };
    BGM.rememberRecent(t.id);
    return { id: t.id, track: t, file: BGM.fileOf(t), volume: t.volume || BGM.DEFAULT_VOLUME, reason: 'random' };
  })();
  if (bgmPick.id) {
    log(`🎵 BGM  ${bgmPick.track.name}（${bgmPick.id}）${bgmPick.reason === 'random' ? '· 随机挑的，页面可换' : ''}`);
  } else {
    warn('曲库为空（bgm/library.json 缺失或没有可用文件），本条将用老的单曲 BGM');
  }

  const bundle = {
    schemaVersion: SCHEMA_VERSION,
    jobId,
    jobToken: crypto.randomBytes(24).toString('base64url'),
    videoName,
    title: o.title || videoName,
    // 2026-11-09：封面候选（页面给三个可点的标题）。统一由上方 coverPick 从
    // cover_titles.py --json-detail 取回：飞书「候选标题」列优先，表格里没有才按文案生成。
    coverCandidates: coverPick.list,
    coverCandidatesSource: coverPick.source,
    // 2026-11-09：把当前封面文案带进 bundle，页面「封面文案」输入框据此预填；
    // 用户在页面上改过的会存在 review_state.coverTitle 里，优先于这个值。
    // 2026-11-12：与封面图上叠的字同源（见 7.5 的 coverTitle）。
    coverTitle,
    duration: +duration.toFixed(3),
    scriptSource,
    // 2026-11-09：默认 BGM（打包时随机挑）。页面读 /bgm/index.json 拿曲库，改了就写 review_state.bgm；
    // 出片时 apply_review 以 review_state.bgm 为准，这里只是「没改过时用什么」。
    bgm: {
      selected: bgmPick.id || '',
      volume: bgmPick.volume,
      name: bgmPick.track ? bgmPick.track.name : '',
    },
    createdAt: isoCst(now),
    audio: {
      file: 'audio.mp3',
      bitrate: kbps,
      bytes: audioBytes,
      channels: 1,
      sampleRate: 44100,
    },
    counts: {
      words: words.filter(w => !w.isGap).length,
      gaps: words.filter(w => w.isGap).length,
      deletedWordIdx: deletedWordIdx.length,
    },
    frames,
    initial: {
      deletedWordIdx,
      deletedSentenceIdx,
      deletedButKept,
      subtitleCues: cues,
      // 2026-11-11 分行前置：cues[].wordIdxs 是行↔词的绑定，页面据此预览并按行编辑；
      // subtitleLineBreaks 是断点的初始态，用户合并/拆分行后写进 review_state.lineBreaks。
      subtitleLineBreaks,
      subtitleInfo: {
        lineCount: cues.length,
        lineBreakSource: final.lineBreakSource || null,
        maxLineLen,
        maxLen: 16,
        basis: final.subBasis || null,
      },
      keeps,
      speechSegments: speechDetect ? speechDetect.speechSegments : [],
      fineSpeechSegments: speechDetect ? (speechDetect.fineSpeechSegments || []) : [],
      edgeOverrides: boundaryOverrides,
      cutOpts: {
        lookBack: 0.6,
        padStart: PAD_SECONDS,
        padEnd: PAD_SECONDS,
        minInternalSilence: 0.2,
      },
    },
    renderOptions: {
      aspect: o.aspect,
      resolution: o.resolution,
      codec: o.codec,
      fps: o.fps,
    },
  };
  writeJSON(path.join(outDir, 'bundle.json'), bundle);
  log(`🧾 bundle.json  预删 ${deletedWordIdx.length} 词 / 整句 ${deletedSentenceIdx.length} 条 / token ${bundle.jobToken.length} 字符`);

  // 8) review_state.json 初始态（§4.3）
  const state = {
    schemaVersion: SCHEMA_VERSION,
    jobId,
    rev: 0,
    updatedAt: isoCst(now),
    finalSelected: deletedWordIdx,
    keptGaps: [],
    manualCuts: [],
    edgeOverrides: [],
    opts: { padStart: PAD_SECONDS, padEnd: PAD_SECONDS },
    corrections: {},
    finalCuts: null,
    lastPos: 0,
    // 2026-11-11：页面定版分行（每行的 words.json 原词下标）。用户没动过时 = 打包时的分行；
    // 改过就由页面写回。apply_review 据此出片，保证「审核页所见 = 成片字幕换行」。
    lineBreaks: subtitleLineBreaks,
    bgm: bgmPick.id || '',      // 页面改 BGM 时覆盖这里；apply_review 读它
    done: false,
    complete: false,
    completedAt: null,
  };
  writeJSON(path.join(outDir, 'review_state.json'), state);

  // 9) 体积汇总
  const totalBytes = fs.readdirSync(outDir).reduce((a, f) => a + fs.statSync(path.join(outDir, f)).size, 0);
  log(`📊 包体积合计 ${(totalBytes / 1048576).toFixed(2)} MB`);
  log(`✅ 打包完成：${outDir}`);

  const url = `http://127.0.0.1:8793/r/${jobId}/?k=${bundle.jobToken}`;
  log(`🔗 审核链接（上传后可用）：${url}`);

  if (o.upload) uploadBundle({ o, ws, outDir, jobId, videoName, url });
}

// ── 上传（rsync → incoming → mv jobs）──────────────────────
function uploadBundle({ o, ws, outDir, jobId, videoName, url }) {
  const remote = o.server;
  const incoming = `/opt/koubo-review/data/incoming/${jobId}/`;
  const jobs = `/opt/koubo-review/data/jobs/${jobId}/`;

  log(`\n🚚 上传到 ${remote} …`);
  try {
    sh('rsync', ['-az', '--partial', '--delete', `${outDir}/`, `${remote}:${incoming}`], { stdio: 'inherit' });
    // 原子可见：先整目录 mv 进 jobs，再删 incoming
    sh('ssh', [remote, `mkdir -p /opt/koubo-review/data/jobs && rm -rf ${jobs} && mv ${incoming} ${jobs} && ls ${jobs} | head -5`],
      { stdio: 'inherit' });
  } catch (e) {
    die(`上传失败：${(e.message || '').split('\n')[0]}`);
  }
  log(`✅ 已落盘 ${jobs}`);

  // ledger（agent 侧台账，§4.5）
  const ledgerPath = path.join(os.homedir(), '.koubo', 'review_jobs.json');
  try {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const ledger = readJSON(ledgerPath, []);
    const arr = Array.isArray(ledger) ? ledger : [];
    const rec = {
      jobId,
      localWs: ws,
      videoName,
      url,
      createdAt: isoCst(new Date()),
      status: 'pending',
      renderedAt: null,
      outputDir: null,
    };
    const i = arr.findIndex(x => x.jobId === jobId);
    if (i >= 0) arr[i] = Object.assign(arr[i], rec); else arr.push(rec);
    writeJSON(ledgerPath, arr);
    log(`📒 ledger 已登记：${ledgerPath}`);
  } catch (e) {
    warn(`ledger 写入失败（不影响上传）：${e.message}`);
  }

  // 服务器 index 登记（§4.5：POST /api/jobs 需 admin_token）
  if (o.register) registerOnServer({ jobId });
  log(`🔗 ${url}`);
}

// ── 封面（v2.3：优先用「渲染好的带标题封面」，不再只截一帧）────────
//   优先级：3_审核/draft_cover.jpg（final 阶段或封面项目导出的成品）
//         → build_cover.py 现场生成（智能选帧 + 睁眼检测 + 标题叠字）
//         → ffmpeg 抽一帧兜底
function buildCover({ ws, outDir, title, video, regenerate = false }) {
  const dir = path.join(outDir, 'frames');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'cover.jpg');

  const shrink = () => {                     // 控制体积：统一缩到 540 宽（竖版 540×960）
    const tmp = dest + '.tmp.jpg';
    try {
      sh('ffmpeg', ['-y', '-loglevel', 'error', '-i', dest, '-vf', 'scale=540:-2', '-q:v', '5', tmp]);
      fs.renameSync(tmp, dest);
    } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch (_) {} }
    return fs.statSync(dest).size;
  };

  // 1) 现成封面（regenerate=true 时跳过：封面文案改过，旧图上叠的是旧字）
  if (!regenerate) {
    for (const rel of ['3_审核/draft_cover.jpg', '3_审核/cover.jpg']) {
      const src = path.join(ws, rel);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, dest);
        const kb = (shrink() / 1024).toFixed(0);
        log(`🖼  封面  用渲染好的 ${rel}（${kb} KB）`);
        return { file: 'cover.jpg', source: 'existing', from: rel };
      }
    }
  }

  // 2) 现场生成（需要源视频 + Pillow）
  if (video && fs.existsSync(video)) {
    try {
      const args = [BUILD_COVER, ws, '--video', video];
      if (title) args.push('--title', title);
      sh(PY_BIN_Q(), args, { stdio: 'pipe' });
      const gen = path.join(ws, '3_审核', 'draft_cover.jpg');
      if (fs.existsSync(gen)) {
        fs.copyFileSync(gen, dest);
        const kb = (shrink() / 1024).toFixed(0);
        log(`🖼  封面  现场生成（抽帧+标题，${kb} KB）`);
        return { file: 'cover.jpg', source: 'generated' };
      }
      warn('build_cover.py 跑完但没产出 draft_cover.jpg，退回抽帧');
    } catch (e) {
      const msg = ((e.stderr || e.message || '') + '').toString().trim().split('\n').slice(-2).join(' ');
      warn(`封面生成失败（退回抽帧）：${msg.slice(0, 160)}`);
    }
  }

  // 3) 兜底：ffmpeg 抽一帧（无标题）
  if (!video || !fs.existsSync(video)) {
    warn('没有源视频，跳过封面');
    return { file: null, source: 'none' };
  }
  try {
    sh('ffmpeg', ['-y', '-loglevel', 'error', '-ss', '0.5', '-i', video,
      '-frames:v', '1', '-vf', 'scale=540:-2', '-q:v', '4', dest]);
    log(`🖼  封面  ffmpeg 抽帧兜底（无标题，${(fs.statSync(dest).size / 1024).toFixed(0)} KB）`);
    return { file: 'cover.jpg', source: 'frame' };
  } catch (e) {
    warn(`封面抽帧失败：${(e.message || '').split('\n')[0]}`);
    return { file: null, source: 'none' };
  }
}

// ── 删除段小图（默认不生成，保留能力：--frames-max N）──────────
function buildSegmentFrames({ outDir, video, words, deletedWordIdx, max }) {
  if (!video || !fs.existsSync(video)) return [];
  const wordList = Array.isArray(words) ? words : [];
  const runs = [];
  let cur = null;
  for (const i of deletedWordIdx) {
    const w = wordList[i];
    if (!w) continue;
    if (cur && w.start - cur.end <= 0.35) { cur.end = w.end; }
    else { cur = { start: w.start, end: w.end, first: i }; runs.push(cur); }
  }
  let cand = runs.filter(r => r.end - r.start >= 0.4);
  if (cand.length > max) {
    const step = (cand.length - 1) / Math.max(1, max - 1);
    cand = Array.from({ length: max }, (_, k) => cand[Math.round(k * step)]);
  }
  const dir = path.join(outDir, 'frames');
  fs.mkdirSync(dir, { recursive: true });
  const items = [];
  for (let k = 0; k < cand.length; k++) {
    const r = cand[k];
    const name = `del-${k + 1}.jpg`;
    try {
      sh('ffmpeg', ['-y', '-loglevel', 'error', '-ss', ((r.start + r.end) / 2).toFixed(2), '-i', video,
        '-frames:v', '1', '-vf', 'scale=240:-2', '-q:v', '6', path.join(dir, name)]);
      items.push({ file: name, start: +r.start.toFixed(2), end: +r.end.toFixed(2), anchor: r.first });
    } catch (e) {
      warn(`删除段 ${k + 1} 抽帧失败：${(e.message || '').split('\n')[0]}`);
    }
  }
  if (items.length) log(`🖼  删除段小图 ${items.length} 张`);
  return items;
}

/**
 * 源视频定位（2026-11-12 修）。
 * 优先级：<工作区>/素材/（run_cut.sh 默认把源视频剪切到这里）
 *       → ~/Movies/原片/ → <工作区根>/ → <输出根>/（老约定，兼容旧工作区）
 * 最后在 素材/ 里按同名/同前缀/唯一视频兜底（收件站文件名可能带 _raw、_spark 等后缀）。
 * 旧实现只找 ~/Movies/原片 和 dirname(dirname(ws))——后者其实是「输出根」，
 * 根本不是工作区，路径素材本地化上线后必然落空，封面就静默没了。
 */
function resolveSourceVideo(ws, videoName) {
  const workRoot = path.dirname(ws);
  const materialDir = path.join(workRoot, '素材');
  const dirs = [materialDir, path.join(os.homedir(), 'Movies', '原片'), workRoot, path.dirname(workRoot)];
  const exts = ['.mp4', '.mov', '.MP4', '.MOV', '.mkv', '.MKV', '.m4v', '.M4V'];
  for (const d of dirs) for (const e of exts) {
    const p = path.join(d, videoName + e);
    if (fs.existsSync(p)) return p;
  }
  try {
    const vids = fs.readdirSync(materialDir).filter(f => /\.(mp4|mov|m4v|mkv)$/i.test(f));
    const stem = f => path.basename(f, path.extname(f));
    const hit = vids.find(f => stem(f) === videoName)
      || vids.find(f => stem(f).startsWith(videoName))
      || (vids.length === 1 ? vids[0] : null);
    if (hit) return path.join(materialDir, hit);
  } catch (e) { /* 素材目录不存在 */ }
  return null;
}

// ── 服务器 index 登记（§4.5）────────────────────────────────
function registerOnServer({ jobId }) {
  const tokFile = path.join(os.homedir(), '.koubo', 'koubo_admin_token');
  let tok = '';
  try { tok = fs.readFileSync(tokFile, 'utf8').trim(); } catch (e) { /* 下面统一提示 */ }
  if (!tok) {
    warn(`--register 跳过：读不到 admin_token（${tokFile}）`);
    return;
  }
  const base = process.env.REVIEW_BASE || 'http://127.0.0.1:8793';
  try {
    const out = sh('curl', ['-sS', '-m', '20', '-X', 'POST', `${base}/api/jobs?k=${tok}`,
      '-H', 'Content-Type: application/json', '-d', JSON.stringify({ jobId })]);
    let j = null;
    try { j = JSON.parse(String(out).trim()); } catch (e) { /* 非 JSON */ }
    if (j && j.ok) log(`✅ 服务器已登记 index.json：${jobId}`);
    else warn(`服务器登记返回异常：${String(out).trim().slice(0, 200)}`);
  } catch (e) {
    // 登记失败不阻塞：页面首访时服务器会按 bundle 自补登记（ensureIndexed）
    warn(`服务器登记失败（链接仍可用，页面首访自补）：${(e.message || '').split('\n')[0]}`);
  }
}

// 给「原地补封面」等工具复用同一套封面/源视频逻辑，避免两份实现漂移。
// 直接 node 本文件时才跑主流程；被 require 时只导出函数。
module.exports = { resolveSourceVideo, buildCover };
if (require.main === module) main();
