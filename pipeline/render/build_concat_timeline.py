#!/usr/bin/env python3
"""build_concat_timeline.py — keeps → Concat 时间线 → 4K 成片（Phase 0 最小可用版）

与 build_jianying_draft.py 的关系：**渲染后端替换**（API 建 Concat 项目，GUI 可直接打开）。
上游产物（finalCuts keeps / 字幕 / 校正 / 封面 / BGM 配置）全部复用，只换渲染后端。

输入：
  --video <mp4>          美颜后源视频（beauty_filter.py 产物）
  --keeps <json>         [[start_us, dur_us], ...]（computeFinalKeeps 格式，源时间）
  --subtitles <json|srt> [{"text","start_us","end_us"}, ...]（源时间；SRT 亦支持）
  --subs-final <subtitles_final.json> 成品契约（skill 粗剪+断句产物直通，推荐主路径）
  --bgm <mp3>            可选 BGM（默认用 skill 内置 bgm/bgm_feng_cure.mp3）
输出：
  --project-dir <dir>    Concat 项目文件夹（concat.json，GUI 最近列表可直接打开）
  --export <mp4>         4K 成片（export.run；竖屏 4K = 源短边 ×2）

传输：
  --transport oneshot    concat-cli api 交互管道（默认，无守护进程）
  --transport serve      连 concat-cli serve（127.0.0.1:7420，首行 auth token）

基准参数（用户验收，勿覆盖默认值）：
  音频链 concat.enhance-voice(65) + 人声统一增益（整片量一次 LUFS，所有 clip
  同一系数）；**不挂逐段 concat.loudness**（2026-11-09 审查改造：逐段归一化会
  造成段间电平跳变、整片只到 -17.18 LUFS），整片响度由出片后 audio_post.py
  一次性归一化到 -15 LUFS（EQ + 真峰控制，视频流 copy）；
  帧率先量化到标准帧率（VFR 源片不再把 29.92fps 传给平台），导出 10bit；
  字幕 = 剪映「黑字白框」预设实样：黑字(700粗) + 细白描边(0.003 帧高 ≈ 剪映
  border_width 0.08) + 投影 + 无底板，13号等效(0.032 帧高)，offsetY 0.30；
  BGM 音量默认自动 duck（人声目标 -15 LUFS 下 14dB → BGM ≈ -29），
  显式 --bgm-volume 可覆盖；循环接缝 0.35s 淡化、片尾 1.8s 淡出（2026-11-09 审查采纳）。
  （历史：2026-10-14 首版用过 background 白底板，用户否决——剪映那套没有底板。）
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))
from concat_rpc import RpcError, make_rpc  # noqa: E402

REPO = os.path.dirname(HERE)
DEFAULT_BGM = os.path.join(REPO, "bgm", "bgm_feng_cure_trimmed.mp3")
DEFAULT_CLI = os.path.join(
    os.environ.get("CONCAT_SRC", os.path.expanduser("~/project/Concat")),
    "src", "target", "release", "concat-cli",
)


def log(msg):
    print(f"· {msg}", flush=True)


# ---------- 工具 ----------

def parse_srt(path):
    """SRT → [{"text","start_us","end_us"}]（源时间，微秒）。"""
    txt = open(path, encoding="utf-8").read()
    blocks = re.split(r"\n\s*\n", txt.strip())
    out = []
    for b in blocks:
        lines = [l for l in b.strip().splitlines() if l.strip()]
        if len(lines) < 2:
            continue
        m = re.match(
            r"(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)",
            lines[1] if "-->" in lines[1] else lines[0],
        )
        if not m:
            continue
        g = [int(x) for x in m.groups()]
        s_us = ((g[0] * 60 + g[1]) * 60 + g[2]) * 1_000_000 + g[3] * 1000
        e_us = ((g[4] * 60 + g[5]) * 60 + g[6]) * 1_000_000 + g[7] * 1000
        text = " ".join(lines[2:]) if "-->" in lines[1] else " ".join(lines[1:])
        out.append({"text": text.strip(), "start_us": s_us, "end_us": e_us})
    return out


def load_subtitles(path):
    if path.lower().endswith(".srt"):
        return parse_srt(path)
    data = json.load(open(path, encoding="utf-8"))
    if isinstance(data, dict) and "lines" in data:  # 字幕断句.json 形态（无时间）
        raise SystemExit("字幕断句.json 无时间轴——请传 subs.json / SRT（Phase 0 输入约定）")
    return data


def build_keeps_seconds(keeps_us):
    """[[start_us, dur_us]] → [(start_s, end_s)]"""
    return [(s / 1e6, (s + d) / 1e6) for s, d in keeps_us]


def src_to_target_s(t_s, keeps_s, tol=0.0):
    """源时间(秒) → 成片时间轴(秒)；不在保留区返回 None。

    tol（秒）：段边界容差，允许略在段外（如 keeps 帧对齐后半帧微移）的
    点吸附进段——2026-10-16 修复：cue 边界映射后恰好落在对齐段边界
    （半开区间 s<=t<e 的 e 上）会返回 None，导致整条字幕被丢弃。
    """
    acc = 0.0
    for s, e in keeps_s:
        if s - tol <= t_s < e + tol:
            t2 = min(max(t_s, s), e - 1e-9)
            if t2 < s:
                t2 = s
            return acc + (t2 - s)
        acc += e - s
    return None


def target_to_source(t_s, keeps_s):
    """成片时间轴(秒) → 源时间(秒)；越界返回 None。"""
    acc = 0.0
    for s, e in keeps_s:
        d = e - s
        if t_s <= acc + d:
            return s + (t_s - acc)
        acc += d
    return None


def source_to_target(t_s, keeps_s, tol=0.0):
    """源时间(秒) → 成片时间轴(秒)；不在保留区返回 None。（同 src_to_target_s，
    独立命名以表达「keeps 对齐后重映射」的语义。）"""
    return src_to_target_s(t_s, keeps_s, tol=tol)


def clamp_span(start_s, end_s, keeps_s):
    """把 [start,end] 按保留区切成成片时间轴上的片段列表（跨删点被切开）。"""
    spans = []
    for ks, ke in keeps_s:
        a, b = max(start_s, ks), min(end_s, ke)
        if b - a > 1e-6:
            acc = sum(e - s for s, e in keeps_s if e <= ks)
            spans.append((acc + (a - ks), acc + (b - ks)))
    return spans


def find_clip_at(view, t):
    """从 EditorView 找时间轴上覆盖 t 的视频 clip。"""
    proj = view.get("project", view)
    tl = None
    for cand in proj.get("timelines", []):
        if cand.get("id") == proj.get("activeTimelineId"):
            tl = cand
            break
    tl = tl or (proj.get("timelines") or [{}])[0]
    best = None
    for c in tl.get("clips", []):
        if c.get("kind") == "video" and c["start"] - 1e-6 <= t < c["start"] + c["duration"] - 1e-6:
            best = c
            break
    return best, tl


# 标准帧率（整数优先）。VFR 源片量化用：平台按恒定帧率处理，奇数帧率会重采样。
STANDARD_RATES = [(24, 1), (25, 1), (30, 1), (50, 1), (60, 1), (120, 1)]


def quantize_rate(num, den):
    """源帧率 → 标准帧率（就近，容差 1fps，超出范围回落 30）。

    返回 (num:int, den:int, fps:float)。29.92 → 30/1；23.98 → 24/1；59.94 → 60/1。
    """
    try:
        fps = float(num) / float(den)
    except (ValueError, ZeroDivisionError):
        return 30, 1, 30.0
    if not (1.0 <= fps <= 240.0):
        return 30, 1, 30.0
    n, d = min(STANDARD_RATES, key=lambda r: abs(r[0] / r[1] - fps))
    if abs(n / d - fps) > 1.0:
        return 30, 1, 30.0
    return n, d, n / d


def measure_lufs(path):
    """ffmpeg ebur128 积分响度（LUFS）；读不出返回 None。

    用途：BGM 音量自动 duck——BGM 曲库入库时归一到了 -18 LUFS，但兜底文件
    （bgm_feng_cure 之外的任何 mp3）没这个保证，必须现场量一次才敢反推音量。
    """
    try:
        r = subprocess.run(
            ["ffmpeg", "-hide_banner", "-nostats", "-i", path,
             "-af", "ebur128=peak=true", "-f", "null", "-"],
            capture_output=True, text=True, timeout=120)
        out = r.stderr or ""
        tail = out[out.rfind("Summary:"):] if "Summary:" in out else out
        for line in tail.splitlines():
            s = line.strip()
            if s.startswith("I:"):
                return float(s.split()[1])
    except Exception:
        pass
    return None


def maybe_denoise_source(src, mode="auto"):
    """把源素材的**人声音轨**降噪一次并缓存，返回可用的视频路径。

    为什么必须在这里、而不是出片后整片处理（2026-11-10 修复）
    ------------------------------------------------------
    成片的 BGM 是 Concat 的一条**独立轨道**混进去的，而 DeepFilterNet / RNNoise
    都是语音增强模型 —— 见到音乐一律当噪声抹掉。实测把已混 BGM 的成片丢进降噪：
    最安静的 BGM 独奏段 −33dB → −61dB，歌直接没了（用户第一时间听出来的就是
    「C 版基本听不到 BGM」）。所以降噪只能作用于**纯人声源**，且必须在混 BGM 之前。

    做法：源音轨降噪 → 视频流 copy 成 `<原名>_dn.mp4` → 让 Concat 拿它当素材。
    时长/帧率/分辨率全部不变，keeps 时间轴零影响。
    失败不毁流程：直接返回原路径（只是没降噪）。
    """
    if mode in ("none", "off", "0"):
        return src
    src = os.path.abspath(src)
    root, _ext = os.path.splitext(src)
    dst = root + "_dn.mp4"
    if os.path.exists(dst) and os.path.getmtime(dst) >= os.path.getmtime(src):
        log(f"人声降噪复用缓存: {os.path.basename(dst)}")
        return dst
    try:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        from audio_post import denoise_track  # noqa: E402
        log("人声降噪（混 BGM 之前，只处理人声源）…")
        tmp = dst + ".part.mp4"
        denoise_track(src, tmp, mode=None if mode == "auto" else mode)
        os.replace(tmp, dst)
        return dst
    except Exception as e:  # noqa: BLE001
        log(f"⚠️ 人声降噪失败，改用原片（时间轴/BGM 不受影响）：{e}")
        return src


def resolve_bgm_volume(bgm_path, args):
    """决定 BGM 音量。

    --bgm-volume 显式给了 → 用它（老行为，run_cut.sh 的 BGM_VOL 环境变量会走到这）。
    没给 → 自动 duck：BGM 目标 = 人声目标响度(args.loudness) - bgm-duck-db，
    换算成增益 = 10^((目标 - BGM实测LUFS)/20)，夹在 [0.05, 0.6]。
    人声 -16 / duck 14 → BGM -30 LUFS（口播清楚，BGM 存在感刚好）。
    """
    if args.bgm_volume is not None:
        return args.bgm_volume, "fixed"
    lufs = measure_lufs(bgm_path)
    if lufs is None or not (-70 < lufs < 0):
        log(f"⚠️ BGM 响度测量失败，退回固定音量 0.158")
        return 0.158, "fallback"
    target_db = args.loudness - args.bgm_duck_db
    vol = 10 ** ((target_db - lufs) / 20.0)
    vol = max(0.05, min(0.6, vol))
    return round(vol, 3), f"auto({lufs:.1f}LUFS→{target_db:.0f}dB)"


# ---------- 主流程 ----------

def main():
    ap = argparse.ArgumentParser(description="keeps → Concat 时间线 → 4K 成片")
    ap.add_argument("--video", required=True)
    ap.add_argument("--cover",
                    help="封面成品 jpg（build_cover.py 产出的 draft_cover.jpg）。"
                         "Concat 项目没有封面概念（剪映草稿的 draft_cover 只在列表"
                         "展示、打开即被时间线帧重画），封面的可靠落点是发布包——"
                         "这里把它复制到成片旁边（<成片名>_封面.jpg），发布时上传")
    ap.add_argument("--burn-cover",
                    help="封面成品 jpg：烧成成片第 1 帧（1/fps 秒的图片层，放在所有轨道最上面）。"
                         "平台封面默认取视频第 0 帧，烧进去就不用再上传图片（2026-11-09 抖音实测）")
    ap.add_argument("--keeps", help="[[start_us,dur_us],...] JSON（源时间）")
    ap.add_argument("--subtitles", help="subs.json 或 SRT（源时间）")
    ap.add_argument("--subs-final",
                    help="skill export_final_subtitles.js 产出的 subtitles_final.json"
                         "（成品契约：keeps {start,end} 秒 + cues 已是成片时间轴，"
                         "直通不再映射；与 --keeps/--subtitles 二选一）")
    ap.add_argument("--voice-denoise", default="auto",
                    choices=["auto", "dfn3", "rnnoise", "none"],
                    help="人声降噪（作用在源音轨上、混 BGM 之前；auto=有 deepFilter 用 DFN3）")
    ap.add_argument("--bgm", default=DEFAULT_BGM)
    ap.add_argument("--project-dir", required=True)
    ap.add_argument("--export", help="输出 mp4（不给则只建项目不导出）")
    ap.add_argument("--name", help="项目名（默认=目录名）")
    ap.add_argument("--transport", choices=["oneshot", "serve"], default="oneshot")
    ap.add_argument("--cli", default=DEFAULT_CLI)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=7420)
    ap.add_argument("--token", default=os.environ.get("CONCAT_API_TOKEN", ""))
    ap.add_argument("--no-4k", action="store_true", help="按源分辨率导出（不放大）")
    ap.add_argument("--codec", default="hevc")
    ap.add_argument("--crf", type=int, default=18)
    ap.add_argument("--ten-bit", dest="ten_bit", action="store_true", default=True,
                    help="HEVC 10bit（默认开：肤色/暗部更干净，体积只大 10~15%%）")
    ap.add_argument("--no-ten-bit", dest="ten_bit", action="store_false")
    # 音频链基准（2026-11-09 改造，见下方第 6 步的说明）
    ap.add_argument("--denoise", type=float, default=0,
                    help="concat.denoise 强度（0=关，默认关）。enhance-voice 自带"
                         "一次 afftdn，两条串联是双重谱减；环境噪声大时再开到 50~60")
    ap.add_argument("--voice-amount", type=float, default=65,
                    help="concat.enhance-voice 强度（自带高通+降噪+去齿音+压缩）")
    ap.add_argument("--loudness", type=float, default=-15.0,
                    help="人声目标响度 LUFS。**不再挂逐段 concat.loudness**，"
                         "整片响度由出片后 audio_post.py 归一化；这里只作"
                         "①人声统一增益的目标 ②BGM duck 的参照")
    # 字幕样式基准（对齐剪映「黑字白框」预设 = 黑字 + 细白描边 + 投影，无底板）：
    # 剪映侧参数（build_jianying_draft.py，源自用户真实草稿）：
    #   font_size=13 bold=True text_color=#000000 border_color=#ffffff border_width=0.08
    #   shadow alpha0.9/angle-45/dist5/smooth0.45 transform_y=-0.55 type=subtitle
    # Concat 侧换算：border_width 0.08 ≈ 字高的 8% ≈ 帧高 0.003（stroke_width 单位=帧高比例）
    # 2026-10-15 用户实测反馈：① 字号加大（0.032→0.044）② 必须显式中文字体——
    # 默认字体无 CJK 字形，逐字回退渲染导致重叠/前几字黑且高 ③ 描边随字号微调
    # 2026-11-09 用户反馈：concat 这条线的字幕「稍微大了一点点，有时候超出屏幕边框」。
    # 原因两条：① 0.044 是当初按「字太小」加大过的（相当于剪映 18 号），偏大；
    #          ② Concat 的 TextStyle.max_width 默认 0，等于不限宽 —— 一行字有多少排多少，
    #            16 个字 × 169px ≈ 2704px，比 2160 的画面还宽，直接出框。
    # 现在：字号收一档（0.044→0.038），并显式给 maxWidth（帧宽比例）让长句自动折行
    # （Concat 用 unicode_linebreak，中文按字折行，不会像按空格折那样整段不换）。
    ap.add_argument("--subtitle-size", type=float, default=0.038)
    ap.add_argument("--subtitle-font", default="PingFang SC",
                    help="中文字体（macOS 系统字体名）；留空则用 Concat 默认字体（中文会错乱）")
    ap.add_argument("--subtitle-color", default="#000000")
    ap.add_argument("--subtitle-bg", default="",
                    help="字幕底板色（''=无底板，对齐剪映；旧版白框效果传 #ffffff）")
    ap.add_argument("--subtitle-stroke", default="#ffffff", help="描边色（''=无描边）")
    ap.add_argument("--subtitle-stroke-width", type=float, default=0.003,
                    help="描边宽度（帧高比例；对齐剪映 border_width 0.08）")
    ap.add_argument("--subtitle-shadow", type=int, default=1, help="1=投影（剪映有）")
    ap.add_argument("--subtitle-offset-y", type=float, default=0.30)
    ap.add_argument("--subtitle-balance-min", type=int, default=15,
                    help="超过这个字数就手动断成等长两行（0=关闭）")
    ap.add_argument("--subtitle-max-width", type=float, default=0.84,
                    help="单行最宽（帧宽比例），超了自动折行；0=不限（会出框，别用）")
    # BGM
    # 2026-11-09 审查采纳（拼接爆音/片尾断切/音量与人声脱钩）：
    #   ① 循环接缝 0.35s 淡入淡出（Concat 0.2.9+ clip 支持 fadeIn/fadeOut，秒）
    #   ② 片尾 1.8s 淡出（不再硬裁）
    #   ③ 音量默认自动 duck：按 BGM 实测 LUFS 反推，落在人声目标响度下 bgm-duck-db dB
    #      （人声链 concat.loudness 目标 -16 → BGM -30 ≈ 人声的 1/5，口播清楚、BGM 存在感够）。
    #      要回老的手动系数：--bgm-volume 0.158（或环境变量 BGM_VOL，run_cut.sh 会透传）。
    ap.add_argument("--bgm-volume", type=float, default=None,
                    help="固定 BGM 音量；不给 = 自动按人声目标反推（推荐）")
    ap.add_argument("--bgm-duck-db", type=float, default=14.0,
                    help="自动模式下 BGM 低于人声目标响度的 dB 数")
    ap.add_argument("--bgm-fade-in", type=float, default=0.5, help="BGM 开头淡入秒数")
    ap.add_argument("--bgm-fade-loop", type=float, default=0.35, help="循环接缝淡入/淡出秒数")
    ap.add_argument("--bgm-fade-out", type=float, default=1.8, help="片尾淡出秒数")
    ap.add_argument("--no-bgm", action="store_true")
    args = ap.parse_args()

    if args.subs_final:
        # 成品契约：架构约定「分行/剪切计算是 skill 的职责，渲染端只消费成品」。
        # subtitles_final.json = export_final_subtitles.js 产出（飞书文案字符对齐 +
        # Agent 断句 + computeFinalKeeps 成片时间线），cues 已在成片时间轴上。
        if args.keeps or args.subtitles:
            raise SystemExit("--subs-final 与 --keeps/--subtitles 二选一")
        fin = json.load(open(args.subs_final, encoding="utf-8"))
        keeps_s = [(float(k["start"]), float(k["end"])) for k in fin["keeps"]]
        cues = [(float(c["start"]), float(c["end"]), c["text"]) for c in fin["cues"]]
        subs = None  # 直通模式：字幕不再过 clamp_span
    else:
        if not args.keeps:
            raise SystemExit("需要 --keeps（或改用 --subs-final 成品契约）")
        keeps_us = json.load(open(args.keeps, encoding="utf-8"))
        keeps_s = build_keeps_seconds(keeps_us)
        cues = None
        subs = load_subtitles(args.subtitles) if args.subtitles else []
    total_keep_s = sum(e - s for s, e in keeps_s)
    log(f"keeps {len(keeps_s)} 段，成片时长 {total_keep_s:.2f}s"
        + (f"，字幕 {len(cues)} 条（成品直通）" if cues is not None else ""))

    # 0) 人声降噪（必须在混 BGM 之前，只作用于纯人声源）
    args.video = maybe_denoise_source(args.video, args.voice_denoise)

    # 1) 探测源视频参数
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height,r_frame_rate,duration", "-of", "json", args.video],
        capture_output=True, text=True)
    st = json.loads(probe.stdout)["streams"][0]
    w, h = st["width"], st["height"]
    num, den = st["r_frame_rate"].split("/")
    dur = float(st.get("duration") or 0)
    fps_src = int(num) / int(den)
    # 帧率量化（2026-11-09）：源片常是 VFR（手机/微信直出，r_frame_rate 可能是
    # 359/12 ≈ 29.92 这种怪值），直接继承到项目和成片，平台二次编码会重采样、
    # 掉帧（实测 11-08 那条成片就是 214051/7153 ≈ 29.92fps）。
    # 就近量化到整数标准帧率（24/25/30/50/60/120）：时间轴按整帧对齐后
    # 导出也是恒定帧率，平台不用猜。
    num, den = str(num), str(den)
    num, den, fps = quantize_rate(num, den)
    log(f"源视频 {w}x{h} @ {fps_src:.3f}fps（量化 → {num}/{den} = {fps:.3f}fps），"
        f"时长 {dur:.2f}s")

    # 1.5) keeps 源侧时长帧对齐（关键修复，2026-10-15 单帧黑屏）。
    # Concat 渲染计划把每个 clip 的 start 和 duration 各自独立 round 到帧
    # （concat-export/resolve.rs quantise）——相邻 clip 浮点严丝合缝，取整后
    # 也可能互相差 1 帧，缝隙帧渲染成黑屏（源码注释："a gap in the timeline
    # really is black"；用户实测 11 处 33ms 黑屏，全部落在保留段边界）。
    # 修复：把每段保留的「源时长」量化为整数帧（只动出点 ≤半帧），split+ripple
    # 累加出的成片边界因此精确落在帧号上，quantise 后相邻 clip 天然无缝。
    keeps_orig = list(keeps_s)
    aligned, prev_end = [], None
    for s, e in keeps_s:
        d_frames = round((e - s) * fps)
        d = d_frames / fps
        if d_frames <= 0:
            continue  # 不足 1 帧的保留段丢弃（原本也无意义）
        if prev_end is not None and s < prev_end:
            s = prev_end + 1 / fps  # 出点右移撞到下一段时顺延（罕见）
        aligned.append((s, s + d))
        prev_end = s + d
    keeps_s = aligned
    total_keep_s = sum(e - s for s, e in keeps_s)
    log(f"keeps 源侧帧对齐：{len(keeps_s)} 段，成片 {total_keep_s:.2f}s"
        f"（{round(total_keep_s * fps)} 帧 @ {fps:.3f}fps）")

    # cues 成品直通时的重映射：cues 的成片时间轴基于 keeps_orig 计算，
    # 对齐后每段边界最多移动半帧，需经 旧keeps→源→新keeps 换算，
    # 否则误差随段数累积（70 段可达 ±0.2s），字幕会逐渐偏离口型。
    if cues is not None:
        total_orig = sum(e - s for s, e in keeps_orig)
        remapped = []
        for a, b, text in cues:
            # 边界钳制：dev 结尾句的 end 可能比 keeps 总长多出零点几秒
            # （词映射余量），越界会让 target_to_source 返回 None 丢整条。
            a = min(max(a, 0.0), total_orig)
            b = min(max(b, 0.0), total_orig)
            sa = target_to_source(a, keeps_orig)
            sb = target_to_source(b, keeps_orig)
            # tol=半帧：cue 边界映射后落在对齐段边界（半开区间 miss）时吸附进段
            ta = source_to_target(sa, keeps_s, tol=0.5 / fps) if sa is not None else None
            tb = source_to_target(sb, keeps_s, tol=0.5 / fps) if sb is not None else None
            if ta is None or tb is None or tb - ta < 0.15:
                continue
            remapped.append((ta, tb, text))
        log(f"cues 重映射：{len(cues)} → {len(remapped)} 条")
        # 相邻重叠钳制：cue 边界词在源时间上可能交叠（ASR 词边界+keeps 映射），
        # 重映射后边界仍交叠 → 渲染时上一句未消失、下一句已出现（叠字闪跳）。
        # 后一条 start 是前一条 end 的硬上限；被压得过短（<0.15s）的前一条删掉。
        remapped.sort(key=lambda x: x[0])
        clamped = []
        for ta, tb, text in remapped:
            if clamped:
                pta, ptb, ptext = clamped[-1]
                if ta < ptb:
                    ptb = ta
                    if ptb - pta < 0.15:
                        clamped.pop()
                    else:
                        clamped[-1] = (pta, ptb, ptext)
            if tb - ta >= 0.15:
                clamped.append((ta, tb, text))
        log(f"cues 重叠钳制：{len(remapped)} → {len(clamped)} 条")
        cues = clamped

    # 2) 建客户端与项目
    rpc = make_rpc(args.transport, cli=args.cli, host=args.host,
                   port=args.port, token=args.token)
    t0 = time.time()
    ver = rpc.call("version")
    log(f"Concat API {ver.get('apiVersion')} / {ver.get('concat')}（{args.transport}）")

    os.makedirs(args.project_dir, exist_ok=True)
    location = os.path.dirname(os.path.abspath(args.project_dir))
    name = args.name or os.path.basename(os.path.abspath(args.project_dir))
    proj_path = os.path.join(location, name)  # create 落在 location/name
    def _create_project():
        return rpc.call("project.create", location=location, name=name,
                        video={"width": w, "height": h, "rateNum": int(num),
                               "rateDen": int(den), "colorSpace": "sdr"})
    try:
        view = _create_project()
    except RpcError as e:
        if "already exists" not in str(e):
            raise
        # 回灌工程是管线产物（全自动渲染、无需人工改）。已存在的旧工程状态不可信
        # （用户在 GUI 打开过 / 上一轮残留）：复用会在旧片段上叠加切分，产出错乱
        # 时间线（实测 2026-11-01：复用后 14 段/25.63s vs 预期 56 段/170.83s，
        # 后续渲染交付了 30s 后无人声的废片）。一律移走旧工程后重建。
        bak = proj_path + ".bak-" + time.strftime("%Y%m%d-%H%M%S")
        os.rename(proj_path, bak)
        log(f"项目已存在，移走旧工程重建（旧工程备份: {bak}）")
        view = _create_project()
    tl0 = [t for t in view["project"]["timelines"]
           if t["id"] == view["project"]["activeTimelineId"]][0]
    track_id = tl0["tracks"][0]["id"] if tl0.get("tracks") else "T1"
    log(f"项目已建: {proj_path}（视频轨 {track_id}，自动进 GUI 最近列表）")

    # 3) 导入素材
    v = rpc.call("media.import", path=proj_path, file=os.path.abspath(args.video))
    media_id = v.get("createdId")
    if not media_id:
        for m in v["project"].get("media", []):
            if os.path.abspath(args.video) in (m.get("path") or ""):
                media_id = m["id"]
                break
    log(f"视频已导入: {media_id}")

    # 4) 摆整段 → 按 keeps 切分 → 删间隙（ripple 闭合）
    view = rpc.call("edit.apply", path=proj_path, command={
        "op": "addClip", "mediaId": media_id, "trackId": track_id, "start": 0})
    clip_id = view.get("createdId")
    clip, _ = find_clip_at(view, 0.0)
    clip_id = clip["id"]
    log(f"整段已上轨: {clip_id}（{clip['duration']:.2f}s）")

    boundaries = sorted({round(t, 4) for t in
                         [b for k in keeps_s for b in k]
                         if 1e-3 < t < clip["duration"] - 1e-3})
    tail_id = clip_id
    for t in boundaries:
        view = rpc.call("edit.apply", path=proj_path, command={
            "op": "splitClips", "clipIds": [tail_id], "time": t})
        tail_id = view.get("createdId") or tail_id
    log(f"切分完成: {len(boundaries)} 个边界")

    view = rpc.call("project.get", path=proj_path)
    _, tl = find_clip_at(view, 0.0)
    segs = [c for c in tl["clips"] if c.get("kind") == "video"]
    gaps, keeps_n = [], 0
    for c in segs:
        a, b = c["start"], c["start"] + c["duration"]
        inside = any(ks - 1e-3 <= a and b <= ke + 1e-3 for ks, ke in keeps_s)
        if inside:
            keeps_n += 1
        else:
            gaps.append(c["id"])
    if gaps:
        view = rpc.call("edit.apply", path=proj_path, command={
            "op": "removeClips", "clipIds": gaps, "ripple": True})
        log(f"删除间隙 {len(gaps)} 段（ripple 闭合）")
    _, tl = find_clip_at(view, 0.0)
    final_dur = max((c["start"] + c["duration"] for c in tl["clips"]
                     if c.get("kind") == "video"), default=0)
    log(f"保留 {keeps_n} 段，时间轴时长 {final_dur:.2f}s"
        f"（预期 {total_keep_s:.2f}s，偏差 {abs(final_dur - total_keep_s):.3f}s）")

    # 偏差致命化（2026-11-01 根因修复）：工程时间轴与定稿 keeps 不一致 = 后续渲染
    # 必交付废片（实测复用路径偏差 145.2s 仍照常渲染）。帧对齐的正常偏差 <0.1s，
    # 阈值 0.5s 已远宽于正常波动；超限即中止，apply_review 会把任务标记为失败，
    # 绝不把垃圾成片送进 4_发布包。
    if abs(final_dur - total_keep_s) > 0.5:
        log(f"❌ 时间轴与定稿 keeps 偏差 {abs(final_dur - total_keep_s):.2f}s（>0.5s）"
            "——工程与定稿不一致，中止回灌")
        sys.exit(3)

    # 5) 字幕轨（addTextClip，above=盖在视频上）
    #    两种输入：--subs-final 成品直通（cues 已是成片时间轴）；
    #    --subtitles 源时间 → clamp_span 按保留区映射（跨删点切开）
    n_sub = 0
    if cues is not None:
        spans_iter = ((a, b, text) for a, b, text in cues)
    else:
        spans_iter = (
            (a, b, s["text"])
            for s in (subs or [])
            for a, b in clamp_span(s["start_us"] / 1e6, s["end_us"] / 1e6, keeps_s)
        )
    # 长句手动断成等长两行（2026-11-09）：0.84 限宽下每行约 13~14 字，
    # 15 字以上会自动折行，末行常只剩 1~2 个字（实测「…几十 / 年」孤字）。
    # 这里按字数对半分，两行都够长，视觉上更稳。Concat 认 \n。
    def _balance(t):
        if "\n" in t:
            return t
        n = len(t)
        if n < args.subtitle_balance_min or n > 26:
            return t
        k = (n + 1) // 2
        # 不要把「14年」「3块」这类数字+单位拆开
        if 0 < k < n and t[k - 1].isdigit() and t[k] in "年月日岁块个次天点折斤":
            k += 1
        return t[:k] + "\n" + t[k:]

    for a, b, text in spans_iter:
        if b - a < 0.15:
            continue
        text = _balance(text)
        style = {"content": text, "fontSize": args.subtitle_size,
                 "fontWeight": 400, "color": args.subtitle_color,
                 "align": "center", "shadow": bool(args.subtitle_shadow),
                 # 显式限宽：0（默认）会让长句一路排出画面外
                 "maxWidth": float(args.subtitle_max_width)}
        if args.subtitle_font:
            style["fontFamily"] = args.subtitle_font
        if args.subtitle_bg:
            style["background"] = args.subtitle_bg
        if args.subtitle_stroke:
            style["strokeColor"] = args.subtitle_stroke
            style["strokeWidth"] = args.subtitle_stroke_width
        rpc.call("edit.apply", path=proj_path, command={
            "op": "addTextClip", "above": True, "start": round(a, 3),
            "duration": round(b - a, 3), "offsetY": args.subtitle_offset_y,
            "style": style})
        n_sub += 1
    if n_sub:
        log(f"字幕 {n_sub} 条上轨（{args.subtitle_size} / {args.subtitle_color} / 描边 "
            f"{args.subtitle_stroke}@{args.subtitle_stroke_width} / 底板 "
            f"{args.subtitle_bg or '无'} / offsetY {args.subtitle_offset_y} / "
            f"maxWidth {args.subtitle_max_width}）")

    # 5.5) 封面烧进第 1 帧（2026-11-09）
    #  平台（抖音/小红书/视频号）的封面默认取视频第 0 帧；剪映那条线靠"第一帧就是封面"，
    #  concat 这边必须自己烧。做法：封面图另起一条轨道放在最上面、只占 1 帧（1/fps）。
    #  不动视频轨、不做 ripple，所以时长/音频/字幕时间轴一个都不受影响。
    if args.burn_cover:
        if not os.path.exists(args.burn_cover):
            log(f"⚠️ 封面文件不存在，跳过烧帧: {args.burn_cover}")
        else:
            mv = rpc.call("media.import", path=proj_path, file=os.path.abspath(args.burn_cover))
            mid = mv.get("createdId")
            tr = rpc.call("edit.apply", path=proj_path, command={"op": "addTrack", "bottom": False})
            tid = tr.get("createdId")
            view = rpc.call("project.get", path=proj_path)
            tl = view["project"]["timelines"][0]
            if not tid:
                tid = tl["tracks"][-1]["id"]
            av = rpc.call("edit.apply", path=proj_path, command={
                "op": "addClip", "mediaId": mid, "trackId": tid, "start": 0})
            cid = av.get("createdId")
            view = rpc.call("project.get", path=proj_path)
            tl = view["project"]["timelines"][0]
            clip = next((c for c in tl["clips"] if c["id"] == cid), None)
            if not clip:
                log("⚠️ 封面 clip 没落到时间线上（addClip 未返回 id），跳过烧帧")
            else:
                over = clip["duration"] - 1.0 / fps
                if over > 0.001:
                    rpc.call("edit.apply", path=proj_path, command={
                        "op": "trimClip", "clipId": cid, "edge": "end", "delta": -over})
                log(f"封面已烧进第 1 帧: {os.path.basename(args.burn_cover)}"
                    f"（{1000.0 / fps:.0f}ms，轨道 {tid}，原时长 {clip['duration']:.2f}s 已裁到 1 帧）")

    # 6) 音频链（每个视频 clip）：人声链 + 统一增益
    #    2026-11-09 改造（依据 docs/Concat升级与B路线审查_2026-11-09.md 的实测）：
    #    ① 去掉逐段 concat.loudness —— 它挂在每个 clip 上，等于 70 段各做一次
    #       独立动态归一化：段间电平跳变，整片也只到 -17.18 LUFS（实测 11-08 那条），
    #       LRA 被压到 3.8 LU——口播该有的语气起伏没了。整片响度改由出片后
    #       audio_post.py 一次性归一化（EQ + loudnorm + 真峰），视频流 copy。
    #    ② 默认去掉独立的 concat.denoise —— enhance-voice 自带一次 afftdn，
    #       两条串联 = 双重谱减（nr 31.5dB + 16.8dB），听感是水声/金属尾音。
    #       环境噪声确实大时再用 --denoise 50~60 单独加回来。
    #    ③ 人声电平用**统一增益**（整片量一次，所有 clip 同一个系数），
    #       保证段间电平一致；BGM duck 的参照仍是 args.loudness。
    view = rpc.call("project.get", path=proj_path)
    _, tl = find_clip_at(view, 0.0)
    vclips = [c for c in tl["clips"] if c.get("kind") == "video"]
    filters = []
    if args.denoise > 0:
        filters.append({"id": "concat.denoise", "params": {"strength": args.denoise}})
    if args.voice_amount > 0:
        filters.append({"id": "concat.enhance-voice",
                        "params": {"amount": args.voice_amount}})
    voice_gain = 1.0
    if args.loudness:
        src_lufs = measure_lufs(args.video)
        if src_lufs is not None and -70 < src_lufs < 0:
            voice_gain = 10 ** ((args.loudness - src_lufs) / 20.0)
            voice_gain = max(0.2, min(5.0, voice_gain))
            log(f"人声统一增益 ×{voice_gain:.3f}（源 {src_lufs:.1f} LUFS → "
                f"目标 {args.loudness} LUFS）")
        else:
            log("⚠️ 源片响度量不到，人声不加增益（出片后整片归一化会兜底）")
    patch_cmds = []
    for c in vclips:
        patch = {}
        if filters:
            patch["filters"] = filters
        if abs(voice_gain - 1.0) > 0.01:
            patch["volume"] = round(voice_gain, 3)
        if patch:
            patch_cmds.append({"op": "updateClip", "clipId": c["id"], "patch": patch})
    if patch_cmds:
        rpc.call("edit.apply", path=proj_path,
                 command={"op": "batch", "commands": patch_cmds})
        log(f"音频链已挂 {len(patch_cmds)} 段: "
            f"{[f['id'] for f in filters] or '无滤镜'}"
            f"（人声增益 ×{voice_gain:.3f}）")

    # 7) BGM（底部新轨，音量自动 duck，循环接缝淡化 + 片尾淡出）
    bgm_ok = False
    if not args.no_bgm and os.path.exists(args.bgm):
        try:
            bgm_volume, bgm_mode = resolve_bgm_volume(os.path.abspath(args.bgm), args)
            log(f"BGM 音量 {bgm_volume}（{bgm_mode}，人声目标 {args.loudness} LUFS"
                f"{'，duck ' + str(args.bgm_duck_db) + 'dB' if bgm_mode == 'auto' else ''}）")
            # 淡出时长不能超过片段本身（最后一段可能被裁到只剩一两秒）
            fade_out_end = max(0.0, min(args.bgm_fade_out, final_dur * 0.4))
            bv = rpc.call("media.import", path=proj_path, file=os.path.abspath(args.bgm))
            bgm_id = bv.get("createdId")
            tr = rpc.call("edit.apply", path=proj_path,
                          command={"op": "addTrack", "bottom": True})
            bgm_track = tr["project"]["timelines"][-1]["tracks"][-1]["id"] \
                if tr.get("project") else "T2"
            bview = rpc.call("edit.apply", path=proj_path, command={
                "op": "addClip", "mediaId": bgm_id, "trackId": bgm_track, "start": 0})
            bgm_clip_id = bview.get("createdId")
            bview2 = rpc.call("project.get", path=proj_path)
            _, tl2 = find_clip_at(bview2, 0.0)
            bgm_clip = next((c for c in tl2["clips"] if c["id"] == bgm_clip_id), None)
            if bgm_clip is None:
                raise RpcError(f"找不到 BGM clip {bgm_clip_id}")
            # addClip start=0 对空轨道不生效（Concat 放到了播放头位置），
            # 用 updateClip 把 clip 移到 0 点
            bgm_start = float(bgm_clip.get("start", 0.0) or 0.0)
            if abs(bgm_start) > 0.05:
                rpc.call("edit.apply", path=proj_path, command={
                    "op": "updateClip", "clipId": bgm_clip_id,
                    "patch": {"start": 0.0}})
                # updateClip 可能不持久，回读确认
                chk = rpc.call("project.get", path=proj_path)
                _, tlchk = find_clip_at(chk, 0.0)
                chk_clip = next((c for c in tlchk["clips"] if c["id"] == bgm_clip_id), None)
                if chk_clip:
                    bgm_start = float(chk_clip.get("start", 0.0) or 0.0)
                if abs(bgm_start) > 0.05:
                    # 2026-10-29：原来只打一行「需手动拖到开头」，但成片时长 = 各轨最大终点，
                    # BGM 后移 20s 会让导出多出 20s 黑场尾（实测 140.3s 的片导出成 160.47s）。
                    # 无人值守时没人去拖，所以这里直接把 BGM 可用长度按真实起点重算（见 bgm_avail）。
                    log(f"⚠️ updateClip start=0 未生效（实际 {bgm_start:.3f}）"
                        f"——BGM 尾部将按真实起点对齐成片末尾，避免成片多出黑场")
            # BGM 可用时长：从它真实起点到成片末尾（正常情况 bgm_start=0，等于 final_dur）
            bgm_dur = float(bgm_clip.get("duration", 0.0) or 0.0)
            rpc.call("edit.apply", path=proj_path, command={
                "op": "updateClip", "clipId": bgm_clip_id,
                "patch": {"volume": bgm_volume}})
            bgm_avail = max(0.5, final_dur - bgm_start)
            # BGM 长度处理：够长就裁尾；不够长就循环拼接铺满成片（2026-10-18 修复 BGM 提前终止）
            if bgm_dur >= bgm_avail - 0.05:
                over = bgm_dur - bgm_avail
                if over > 0.05:
                    rpc.call("edit.apply", path=proj_path, command={
                        "op": "trimClip", "clipId": bgm_clip_id, "edge": "end",
                        "delta": -round(over, 3)})
                # 开头淡入 + 片尾淡出（单曲够长时不裁死，让结尾自然收掉）
                rpc.call("edit.apply", path=proj_path, command={
                    "op": "updateClip", "clipId": bgm_clip_id,
                    "patch": {"volume": bgm_volume,
                              "fadeIn": min(args.bgm_fade_in, bgm_avail * 0.4),
                              "fadeOut": fade_out_end}})
                log(f"BGM 已上底部轨 {bgm_track}（clip {bgm_clip_id}，音量 "
                    f"{bgm_volume}，淡入 {args.bgm_fade_in}s / 淡出 {fade_out_end}s，"
                    f"裁至 {final_dur:.1f}s）")
            else:
                # BGM 比成片短：从 bgm_start+bgm_dur 位置开始重复 addClip 直到覆盖。
                # 接缝处理（2026-11-09）：每段尾部/下一段头部各做 0.35s 淡出淡入——
                # 硬接在波形不连续处会有可听爆音（审查采纳①）；首段开头淡入、末段片尾淡出。
                loop_count = 1
                pos = bgm_start + bgm_dur
                last_lp = None
                seam = min(args.bgm_fade_loop, max(0.1, bgm_dur * 0.25))
                rpc.call("edit.apply", path=proj_path, command={
                    "op": "updateClip", "clipId": bgm_clip_id,
                    "patch": {"volume": bgm_volume,
                              "fadeIn": min(args.bgm_fade_in, bgm_dur * 0.4),
                              "fadeOut": seam}})
                while pos < final_dur - 0.05:
                    v = rpc.call("edit.apply", path=proj_path, command={
                        "op": "addClip", "mediaId": bgm_id, "trackId": bgm_track, "start": round(pos, 3)})
                    lp = v.get("createdId")
                    if lp:
                        rpc.call("edit.apply", path=proj_path, command={
                            "op": "updateClip", "clipId": lp,
                            "patch": {"volume": bgm_volume,
                                      "fadeIn": seam,
                                      "fadeOut": seam}})
                        last_lp = lp
                    loop_count += 1
                    pos += bgm_dur
                # 裁最后一段尾部到成片长度，并给真正的片尾淡出
                if last_lp:
                    over = (pos - bgm_dur) + bgm_dur - final_dur
                    over = max(0, over)
                    if over > 0.05:
                        rpc.call("edit.apply", path=proj_path, command={
                            "op": "trimClip", "clipId": last_lp, "edge": "end",
                            "delta": -round(over, 3)})
                    last_dur = max(0.5, bgm_dur - over)
                    rpc.call("edit.apply", path=proj_path, command={
                        "op": "updateClip", "clipId": last_lp,
                        "patch": {"fadeOut": max(0.0, min(fade_out_end, last_dur * 0.4))}})
                log(f"BGM 已上底部轨 {bgm_track}（{loop_count} 段循环拼接至 {final_dur:.1f}s，"
                    f"音量 {bgm_volume}，接缝淡化 {seam}s，片尾淡出 {fade_out_end}s）")
            bgm_ok = True
        except RpcError as e:
            log(f"⚠️ BGM 上轨失败（不阻断）: {e}")
    rpc.call("project.save", path=proj_path)
    log(f"项目已保存: {proj_path}")

    # 8) 导出 4K（竖屏 4K = 短边 ×2）
    if args.export:
        if args.no_4k:
            ow, oh = w, h
        else:
            ow, oh = w * 2, h * 2
        log(f"开始导出 {ow}x{oh} {args.codec} crf{args.crf} …")
        t1 = time.time()
        started = rpc.call("export.run", path=proj_path,
                           output=os.path.abspath(args.export),
                           width=ow, height=oh, codec=args.codec, crf=args.crf,
                           preset="medium", tenBit=bool(args.ten_bit),
                           colorRange="limited",
                           rateNum=int(num), rateDen=int(den))
        job = started["job"]

        def on_prog(p):
            log(f"  渲染中 {p.get('stage')} {p.get('frame')}/{p.get('total')}")

        state, p = rpc.wait_job(job, on_progress=on_prog)
        if state == "failed":
            log(f"❌ 导出失败: {p.get('error')}")
            rpc.call("project.close", path=proj_path, save=True)
            rpc.close()
            return 2
        el = time.time() - t1
        log(f"✅ 导出完成: {args.export}（{ow}x{oh}，耗时 {el:.1f}s，"
            f"合 {el / max(final_dur, 0.1):.2f}x 实时）")

    # 9) 封面（发布包资产，非时间线内容）——复制到成片旁边供发布上传
    if args.cover:
        import shutil
        if not os.path.exists(args.cover):
            log(f"⚠️ 封面文件不存在，跳过: {args.cover}")
        else:
            base = (os.path.splitext(os.path.abspath(args.export))[0]
                    if args.export else proj_path)
            dst = f"{base}_封面.jpg"
            shutil.copyfile(args.cover, dst)
            log(f"封面已就位: {dst}（编辑方式：改 2_分析/封面.json 的 title/time 后"
                f"重跑 build_cover.py，或直接用图片编辑器改这张 jpg）")

    rpc.call("project.close", path=proj_path, save=True)
    rpc.close()
    log(f"总耗时 {time.time() - t0:.1f}s；项目可在 Concat.app 最近列表打开手动调整")
    return 0


if __name__ == "__main__":
    sys.exit(main())
