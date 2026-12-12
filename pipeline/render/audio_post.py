#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
audio_post.py — 成片音频「整片级」后处理（人声塑形 + 响度归一化 + 真峰控制）

为什么必须放在 Concat 之外做
----------------------------
`concat.loudness` 是一个**效果包**，挂在 clip 上 = 每个保留段各自跑一次
loudnorm。后果（2026-11-09 实测 11-08 那条成片）：

  * 70 段 = 70 次独立动态归一化，短段（0.3s）填不满 loudnorm 的 3s 窗口，
    段与段之间电平跳变；
  * 整片混完只到 **-17.18 LUFS**（目标是 -16），因为"每段达标"≠"整片达标"，
    BGM 还要再往下压；
  * LRA 被压到 3.8 LU——听感是"每句话都一模一样响"，口播该有的起伏没了。

整片级处理只能在混音**之后**做，所以：clip 上只留「降噪 + 人声链」（不做响度），
渲染出片后由本模块统一处理。

处理链（2026-11-10 重构，实测见 CHANGELOG）
------------------------------------------
  ① 降噪（独立 wav 预处理，不进主 -af 链）
       dfn3     DeepFilterNet3 --atten-lim 40：噪底 −27.4 → −74.7 dB，
                语音电平只降 0.95 dB（RNNoise 要降 2.4）
       rnnoise  ffmpeg arnndn + sh.rnnn：噪底 −48 dB，零 Python 依赖的兜底
       none     不降噪
  ② highpass 70Hz            → 去空调/桌面隆隆声
  ③ equalizer 250Hz −2dB     → 去"盒音"、减鼻音（近距离口播的浑浊）
  ④ equalizer 3200Hz +2dB    → 提清晰度（字头更"抓耳"）
  ⑤ deesser + 轻压缩          → 齿音不刺、句内音量差压平
  ⑥ loudnorm I=-15 TP=-2.5   → 动态模式归一化（linear 必然失效，见 LIMIT_LIN 注释）
  ⑦ volume 补差 + alimiter   → 落点收敛到 −15 ±0.4，真峰卡在 −2.5

为什么是「降噪单独跑一遍 wav」而不是挂在一条 -af 里
--------------------------------------------------
arnndn 与 equalizer/deesser/loudnorm 同链会产出 NaN，AAC 编码整轨失败
（`Input contains (near) NaN/+-Inf`）。二分定位：arnndn+compressor OK，
arnndn+loudnorm / arnndn+deesser 都炸。所以两条降噪统一走「先出 wav 再 mux」。

  * **不接 alimiter**：ffmpeg 的 alimiter 默认开 auto-level（level=true），
    会把信号往上抬，实测把真峰从 -1.29 抬到 -1.03（更糟）；关掉 auto-level
    后它又会啃掉约 1.5dB 平均响度。真峰交给 loudnorm 的 TP 参数管。
  * **TP 目标取 -2.5**：实测 TP=-1.5 → 真峰 -1.29；TP=-2.0 → 真峰 -1.04（非单调，
    线性模式的限幅与重采样相互作用）；TP=-2.5 → 真峰 -2.20，稳。
  * **视频流 copy**（不重编码）：没有二次画质损失，只重编音频，
    132s 成片全流程约 60s（其中两遍测量各 ~20s）。

用法
----
  from audio_post import postprocess_audio
  info = postprocess_audio("成片.mp4", target_lufs=-15.0)

命令行：
  python3 audio_post.py <成片.mp4> [--target -15] [--out 另存] [--dry-run]
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

DEFAULT_TARGET = -15.0     # 短视频平台甜区 -16 ~ -14
DEFAULT_TP = -2.5          # loudnorm 的真峰目标（实测落点 -2.2 dBTP）
DEFAULT_LRA = 11.0
# 末级限幅（2026-11-10 新增）：-2.5 dBFS = 0.7499 线性
# 为什么必须有它：手机近讲的口播源「真峰常为正」（实测 +0.02 ~ +0.20 dBTP，
# 录制端已经削顶），crest 17~19dB，而 I=-15/TP=-2.5 只允许 12.5dB crest。
# 于是 loudnorm 的 linear 模式**必然**因 TP 约束失效、静默退回 dynamic，
# 落点偏 1.7~1.9dB（target_offset 就是它自己算出来的修正量，dynamic 下吃不到）。
# 实测结论：linear 两遍法在这批素材上永远走不到，已弃用；改为
# 「loudnorm(dynamic) → volume 补差 → alimiter 兜底」并在外层收敛。
LIMIT_LIN = 0.7499         # -2.5 dBFS
LIMIT_ATTACK = 5           # ms
LIMIT_RELEASE = 50         # ms
MAX_TRIM_DB = 8.0          # 单轮 volume 补差上限（防止异常素材把片子拉爆）
LOUD_TOL = 0.4             # 落点容差：超过就再补一轮
# 人声塑形（70 后女声 + 手机近讲）
EQ_PROFILE = [
    ("equalizer=f=250:t=q:w=1.0:g=-2", "去盒音/减鼻音"),
    ("equalizer=f=3200:t=q:w=1.2:g=2", "提清晰度"),
]
EQ_CHAIN = ",".join(f for f, _ in EQ_PROFILE)
# 人声美化（2026-11-10 新增）：齿音抑制 + 轻压缩，把音量差压平、字头更实，
# 但保持口播的自然度（阈值 -18dB / 比 2.5 属于「轻」档，不做广播级压扁）。
BEAUTIFY_CHAIN = ",".join([
    "deesser=i=0.4:m=0.5:f=0.5",                                  # 齿音（s/ci/xi）刺耳
    "acompressor=threshold=-18dB:ratio=2.5:attack=8:release=180:makeup=2",  # 轻压缩
])

# ── 降噪（2026-11-10 新增）───────────────────────────────────────
# 事故背景：这条链原来**完全没有降噪**，只有 highpass + EQ + loudnorm。
# 实测源片噪底 -53.5dB、语音 -27dB；loudnorm 抬 12dB 后噪底到 -44dB，
# 安静段落能明显听到环境底噪（手机复检时用户听出来的）。
# 三档（AUDIO_DENOISE=dfn3|rnnoise|none），默认自动挑：
#   dfn3    DeepFilterNet3：VoiceBank-DEMAND 824 条上 PESQ 3.05，
#           RNNoise 0.2 是 2.46、ffmpeg arnndn 2.15、afftdn 2.09；
#           12dB 抑制档下 824 条**没有一条比原声更差**。需要 deepFilter 可执行文件。
#   rnnoise ffmpeg 内置 arnndn + sh.rnnn 模型（零 Python 依赖，实测噪底 -12~-15dB）
#   none    不降噪（只留 EQ，回到旧行为）
RNNOISE_MODEL = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..",
                                             "assets", "rnnoise", "sh.rnnn"))
DFN3_BIN_CANDIDATES = [
    os.environ.get("DEEPFILTER_BIN", ""),
    os.path.expanduser("~/.local/share/koubo-audio-venv/bin/deepFilter"),
    "/opt/homebrew/bin/deep-filter",
    os.path.expanduser("~/.local/bin/deep-filter"),
]
DFN3_MODEL = os.environ.get("DEEPFILTER_MODEL", "DeepFilterNet3")
# 最大衰减上限（dB）。不设 = 无限衰减，安静段会被压成数字静音（实测 Noise floor
# = -inf），句子停顿处会出现「死寂」，反而不自然。实测 40dB 时噪底 -74.7dB
# （原始 -27.4），语音电平只降 0.95dB —— 噪底压掉 47dB 又留了一口气。
DFN3_ATTEN_LIM = int(os.environ.get("DEEPFILTER_ATTEN_LIM", "40"))


def _find_dfn3():
    for p in DFN3_BIN_CANDIDATES:
        if p and os.path.exists(p) and os.access(p, os.X_OK):
            return p
    return None


def resolve_denoise(mode=None):
    """返回 (mode, 说明)。mode 未指定时按可用性自动挑。"""
    want = (mode or os.environ.get("AUDIO_DENOISE") or "auto").lower()
    if want in ("none", "off", "0"):
        return "none", "按参数关闭"
    if want == "dfn3":
        b = _find_dfn3()
        return ("dfn3", f"DeepFilterNet3（{b}）") if b else ("rnnoise", "要 dfn3 但找不到 deepFilter，回退 RNNoise")
    if want == "rnnoise":
        return "rnnoise", "ffmpeg arnndn + sh.rnnn"
    # auto
    b = _find_dfn3()
    if b:
        return "dfn3", f"自动选 DeepFilterNet3（{b}）"
    if os.path.exists(RNNOISE_MODEL):
        return "rnnoise", "自动选 RNNoise（没装 deepFilter）"
    return "none", "既没 deepFilter 也没 RNNoise 模型——不降噪"


def denoise_chain(mode):
    """降噪滤镜段（供 ffmpeg -af 用）。dfn3 走前置 wav 处理，这里返回空。"""
    if mode == "rnnoise" and os.path.exists(RNNOISE_MODEL):
        return f"arnndn=m='{RNNOISE_MODEL}'"
    return ""


def _rnnoise_prepass(src, tmp_dir):
    """RNNoise（ffmpeg arnndn）独立前置：必须单独跑一遍 wav。

    2026-11-10 实测：arnndn 直接挂在 -af 链里、后面接 equalizer/deesser/loudnorm
    会产出 NaN，AAC 编码整轨失败（`Input contains (near) NaN`）。单独跑成 wav 再合成
    完全正常——所以两种降噪都走「先出 wav 再 mux」这一条路。
    """
    wav = os.path.join(tmp_dir, "rn_in.wav")
    out = os.path.join(tmp_dir, "rn_out.wav")
    proc = _run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", src,
                 "-vn", "-ac", "1", "-ar", "48000", "-c:a", "pcm_s16le", wav])
    if proc.returncode != 0:
        raise RuntimeError(f"抽音频失败: {(proc.stderr or '')[-400:]}")
    proc = _run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", wav,
                 "-af", f"arnndn=m='{RNNOISE_MODEL}'", "-c:a", "pcm_s16le", out])
    if proc.returncode != 0 or not os.path.exists(out):
        raise RuntimeError(f"arnndn 失败: {(proc.stderr or '')[-400:]}")
    return out


def _dfn3_prepass(src, tmp_dir):
    """用 DeepFilterNet3 处理一条音频（48k 单声道 wav），返回处理后的 wav 路径。"""
    bin_ = _find_dfn3()
    if not bin_:
        raise RuntimeError("找不到 deepFilter 可执行文件")
    wav = os.path.join(tmp_dir, "df_in.wav")
    proc = _run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", src,
                 "-vn", "-ac", "1", "-ar", "48000", "-c:a", "pcm_s16le", wav])
    if proc.returncode != 0:
        raise RuntimeError(f"抽音频失败: {(proc.stderr or '')[-400:]}")
    outdir = os.path.join(tmp_dir, "df_out")
    os.makedirs(outdir, exist_ok=True)
    # 清掉 PYTHONPATH：宿主注入的 shim 会拦 tempfile.mkdir，deepFilter 一启动就崩。
    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    proc = _run([bin_, "-m", DFN3_MODEL, "--atten-lim", str(DFN3_ATTEN_LIM),
                 "-o", outdir, wav], env=env)
    if proc.returncode != 0:
        raise RuntimeError(f"deepFilter 失败: {((proc.stderr or '') + (proc.stdout or ''))[-400:]}")
    cands = [os.path.join(outdir, f) for f in os.listdir(outdir) if f.lower().endswith(".wav")]
    if not cands:
        raise RuntimeError("deepFilter 没有产出 wav")
    return cands[0]



def _split_channels(src, tmp_dir):
    """把多声道音轨拆成逐声道 48k 单声道 wav。立体声要逐声道降噪
    （DFN3/RNNoise 都是单通道模型），否则会丢掉左右差异、声音变扁。"""
    meta = stream_metrics(src)
    ch = int(meta.get("channels") or 1)
    sr = int(meta.get("sample_rate") or 48000)
    outs = []
    for i in range(ch):
        w = os.path.join(tmp_dir, f"ch{i}.wav")
        proc = _run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", src,
                     "-vn", "-af", f"pan=mono|c0=c{i}", "-ar", str(sr),
                     "-c:a", "pcm_s16le", w])
        if proc.returncode != 0 or not os.path.exists(w):
            raise RuntimeError(f"拆声道失败(ch{i}): {(proc.stderr or '')[-300:]}")
        outs.append(w)
    return outs, ch, sr


def denoise_track(src, out, mode=None, atten_lim=None, eq=True, beautify=True):
    """只对人声音轨降噪，视频流 copy —— 用在「混 BGM 之前」。

    为什么必须在这里做：成片里的 BGM 是独立轨道混进去的，而 DeepFilterNet /
    RNNoise 都是**语音增强**模型，见到音乐一律当噪声抹掉。实测把整片丢进去，
    原片最安静段落（BGM 独奏处）-33dB → -61dB，歌直接没了。
    所以降噪只能作用于纯人声源，混 BGM 和整片 loudnorm 仍由原链路负责。

    人声塑形（EQ / 齿音 / 轻压缩）也一并在这一步做：这些本来就只对人声有意义，
    放在混完 BGM 的成片上会连音乐一起改（压缩器尤其明显，BGM 会被压扁）。
    出片后 audio_post 只保留 loudnorm + 真峰限幅。
    """
    mode, why = resolve_denoise(mode)
    info = {"src": src, "out": out, "denoise": mode, "reason": why}
    if mode == "none":
        shutil.copy2(src, out)
        info["note"] = "不降噪，直接复制"
        return info

    meta = stream_metrics(src)
    tmp_dir = tempfile.mkdtemp(prefix="denoise-")
    try:
        chans, nch, sr = _split_channels(src, tmp_dir)
        done = []
        for i, w in enumerate(chans):
            sub = os.path.join(tmp_dir, f"d{i}")
            os.makedirs(sub, exist_ok=True)
            done.append(_dfn3_prepass(w, sub) if mode == "dfn3"
                        else _rnnoise_prepass(w, sub))
        # 合并回原声道数
        if nch == 1:
            mixed = done[0]
        else:
            inputs = []
            for w in done:
                inputs += ["-i", w]
            mixed = os.path.join(tmp_dir, "merged.wav")
            proc = _run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"] + inputs
                        + ["-filter_complex", f"amerge=inputs={nch}",
                           "-c:a", "pcm_s16le", mixed])
            if proc.returncode != 0 or not os.path.exists(mixed):
                raise RuntimeError(f"合回 {nch} 声道失败: {(proc.stderr or '')[-300:]}")
        # 人声塑形（EQ / 齿音 / 轻压缩）—— 只对人声，不碰 BGM
        if eq or beautify:
            shaped = os.path.join(tmp_dir, "shaped.wav")
            chain = ",".join((["highpass=f=70"] if eq else [])
                             + ([EQ_CHAIN] if eq else [])
                             + ([BEAUTIFY_CHAIN] if beautify else []))
            proc = _run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                         "-i", mixed, "-af", chain, "-c:a", "pcm_s16le", shaped])
            if proc.returncode != 0 or not os.path.exists(shaped):
                raise RuntimeError(f"人声塑形失败: {(proc.stderr or '')[-300:]}")
            mixed = shaped
        # 视频流 copy，只换音轨
        proc = _run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                     "-i", src, "-i", mixed, "-map", "0:v:0", "-map", "1:a:0",
                     "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", str(sr),
                     "-movflags", "+faststart", out])
        if proc.returncode != 0 or not os.path.exists(out):
            raise RuntimeError(f"写降噪源失败: {(proc.stderr or '')[-400:]}")
        info.update({"channels": nch, "sample_rate": sr,
                     "duration": meta.get("duration")})
        log(f"人声降噪完成：{os.path.basename(src)} → {os.path.basename(out)}"
            f"（{mode}，{nch} 声道）")
        return info
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


# ── 窄带音调噪声抑制（2026-11-10 新增）──────────────────────────────
# 场景：窗外一声汽车喇叭 / 警报 / 电流嗡鸣。DeepFilterNet 这类语音增强模型
# 对付不了它 —— 喇叭有完整的谐波结构，模型会当成人声谐波保留下来。
# 实测这条片子：6.85~7.95s 在 2710/3158/5461 Hz 冒出窄带，相对参考段
# +17.5 / +29.2 / +52.8 dB；DFN3 只压到 −6.8 / +2.8 / +31.0，仍能听见。
# 做法：STFT 域对「指定频率 × 指定时间段」做窄带衰减，两端淡入淡出防咔嗒。
# 因为只在设定时间窗内动手，BGM（时刻不同）完全不受影响。
def _read_f32(path, sr):
    """用 ffmpeg 解成 float32 裸流读进来，返回 (channels, samples)。"""
    import numpy as np
    meta = stream_metrics(path)
    ch = int(meta.get("channels") or 1)
    proc = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-vn",
                           "-f", "f32le", "-acodec", "pcm_f32le", "-"],
                          capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError("抽音频失败")
    return np.frombuffer(proc.stdout, dtype=np.float32).reshape(-1, ch).T.copy(), sr


def notch_tones(path, targets, sr=48000, bw=120.0, depth_db=40.0,
                fade=0.06, out=None):
    """在 path 上对 targets 指定的 (频率, 起秒, 止秒) 做窄带抑制。

    返回处理后的文件路径（视频流 copy）。没有 numpy 时直接返回原路径。
    """
    try:
        import numpy as np
    except ImportError:
        log("⚠️ 没有 numpy，跳过窄带抑制")
        return path, []
    if not targets:
        return path, []

    data, _ = _read_f32(path, sr)
    nch, total = data.shape
    N, HOP = 2048, 512
    w = np.sqrt(np.hanning(N + 1)[:-1])
    nfr = 1 + (total - N) // HOP
    need = (nfr - 1) * HOP + N
    pad = np.zeros((nch, need), dtype=np.float32)
    pad[:, :min(total, need)] = data[:, :need]
    freqs = np.fft.rfftfreq(N, 1 / sr)
    times = (np.arange(nfr) * HOP + N / 2) / sr
    g = 10 ** (-depth_db / 20.0)
    applied = []
    for ci in range(nch):
        S = np.stack([np.fft.rfft(pad[ci, i*HOP:i*HOP+N] * w) for i in range(nfr)])
        touched = False
        for f0, t0, t1 in targets:
            kk = np.where(np.abs(freqs - f0) <= bw)[0]
            if len(kk) == 0 or t1 <= t0:
                continue
            wgt = (np.clip((times - (t0 - fade)) / fade, 0, 1)
                   * np.clip(((t1 + fade) - times) / fade, 0, 1))
            if wgt.max() <= 0:
                continue
            S[:, kk] *= (1 - (1 - g) * wgt)[:, None]
            touched = True
            if ci == 0:
                applied.append((f0, t0, t1))
        y = np.zeros(need, dtype=np.float64)
        nrm = np.zeros(need, dtype=np.float64)
        for i in range(nfr):
            y[i*HOP:i*HOP+N] += np.fft.irfft(S[i], N) * w
            nrm[i*HOP:i*HOP+N] += w ** 2
        pad[ci] = (y / np.maximum(nrm, 1e-8))[:need][:total]
    if not applied:
        return path, []

    tmp_dir = tempfile.mkdtemp(prefix="notch-")
    tmp = out or os.path.join(tmp_dir, "out" + os.path.splitext(path)[1])
    try:
        raw = os.path.join(tmp_dir, "n.f32")
        pad.astype(np.float32).T.tofile(raw)
        proc = _run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                     "-f", "f32le", "-ar", str(sr), "-ac", str(nch), "-i", raw,
                     "-i", path, "-map", "1:v:0", "-map", "0:a:0",
                     "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
                     "-shortest", "-movflags", "+faststart", tmp])
        if proc.returncode != 0 or not os.path.exists(tmp):
            raise RuntimeError(f"窄带抑制写盘失败: {(proc.stderr or '')[-400:]}")
        for f0, t0, t1 in applied:
            log(f"窄带抑制 {f0:.0f}Hz  {t0:.2f}~{t1:.2f}s（−{depth_db:.0f}dB，±{bw:.0f}Hz）")
        return tmp, applied
    finally:
        pass


def parse_notch(spec):
    """解析 "2710:6.85-7.95;3158:6.85-7.95" 这种串。"""
    out = []
    if not spec:
        return out
    for item in str(spec).replace("；", ";").split(";"):
        item = item.strip()
        if not item:
            continue
        try:
            f, span = item.split(":")
            t0, t1 = span.split("-")
            out.append((float(f), float(t0), float(t1)))
        except ValueError:
            log(f"⚠️ 忽略无法解析的窄带参数: {item}")
    return out


def log(msg):
    print(f"· {msg}", flush=True)


def _run(cmd, env=None):
    return subprocess.run(cmd, capture_output=True, text=True, env=env)


def _ffprobe(path):
    out = _run(["ffprobe", "-v", "error", "-show_streams", "-show_format",
                "-of", "json", path]).stdout
    return json.loads(out)


def stream_metrics(path):
    """成片的量化体检：帧率、分辨率、码率、音频参数。探不出来给 {}（不抛异常）。"""
    try:
        info = _ffprobe(path)
    except Exception:  # noqa: BLE001
        return {}
    vs = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), None)
    aus = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), None)
    fmt = info.get("format", {})
    m = {
        "duration": float(fmt.get("duration") or 0),
        "size": int(fmt.get("size") or 0),
        "bitrate": int(fmt.get("bit_rate") or 0),
    }
    if vs:
        num, den = (vs.get("r_frame_rate") or "0/0").split("/")
        try:
            fps = float(num) / float(den) if float(den) else 0.0
        except (ValueError, ZeroDivisionError):
            fps = 0.0
        m.update({
            "width": vs.get("width"), "height": vs.get("height"),
            "codec": vs.get("codec_name"), "fps": fps,
            "fps_rational": vs.get("r_frame_rate"),
            "pix_fmt": vs.get("pix_fmt"),
            "v_bitrate": int(vs.get("bit_rate") or 0),
        })
    if aus:
        m.update({
            "a_codec": aus.get("codec_name"),
            "sample_rate": int(aus.get("sample_rate") or 0),
            "channels": aus.get("channels"),
            "a_bitrate": int(aus.get("bit_rate") or 0),
        })
    return m


def measure_loudness(path, with_eq=False):
    """量整片的响度/真峰值/动态范围。

    with_eq=True 时把 EQ 也算进去（= loudnorm 在处理链里真正看到的信号）。
    返回 loudnorm 的 JSON；量不到返回 None。
    """
    if isinstance(with_eq, str) and with_eq:
        pre = with_eq if with_eq.endswith(",") else with_eq + ","
    else:
        pre = (EQ_CHAIN + ",") if with_eq else ""
    af = f"{pre}loudnorm=I={DEFAULT_TARGET}:TP={DEFAULT_TP}:LRA={DEFAULT_LRA}:print_format=json"
    proc = _run(["ffmpeg", "-hide_banner", "-nostats", "-i", path, "-af", af, "-f", "null", "-"])
    blocks = re.findall(r"\{[^{}]*\"input_i\"[^{}]*\}", proc.stderr or "", re.S)
    if not blocks:
        return None
    try:
        return json.loads(blocks[-1])
    except json.JSONDecodeError:
        return None


def _build_filter(target, tp, lra, measured=None, use_eq=True, pre="", beautify=True,
                  trim_db=0.0, limit=True):
    """拼正式处理链。

    pre      : 降噪等前置滤镜段（dfn3/rnnoise 走 wav 预处理，这里一般空）
    trim_db  : loudnorm 之后的整体增益补偿（dB），用来把落点拉回 target
    limit    : 末尾挂 alimiter 兜底真峰。loudnorm 在 dynamic 模式下压不住
               「已经削顶的源」，必须有一级真限幅，否则 AAC 编码后再削一次。

    measured/linear 参数保留但默认不用：实测这批口播源 TP 恒为正，
    linear=true 的增益会被 TP 约束否决、静默退回 dynamic，等于白算。
    """
    parts = []
    if pre:
        parts.append(pre)
    parts.append("highpass=f=70")
    if use_eq:
        parts.append(EQ_CHAIN)
    if beautify:
        parts.append(BEAUTIFY_CHAIN)
    if measured:
        ln = (f"loudnorm=I={target}:TP={tp}:LRA={lra}"
              f":measured_I={measured.get('input_i')}"
              f":measured_TP={measured.get('input_tp')}"
              f":measured_LRA={measured.get('input_lra')}"
              f":measured_thresh={measured.get('input_thresh')}"
              + (f":offset={measured.get('target_offset')}"
                 if measured.get("target_offset") else ""))
    else:
        ln = f"loudnorm=I={target}:TP={tp}:LRA={lra}"
    parts.append(ln)
    if abs(trim_db) > 0.01:
        parts.append(f"volume={trim_db:.2f}dB")
    if limit:
        parts.append(f"alimiter=limit={LIMIT_LIN}:attack={LIMIT_ATTACK}"
                     f":release={LIMIT_RELEASE}:level=disabled")
    return ",".join(parts)


def _verify(path, expect_dur, target, tp_tol=1.0):
    """处理结果的体检：时长没跑、音轨还在、响度在范围内。
    返回 (ok, 说明, 实测I)。实测 I 供外层收敛补偿用（量不到给 None）。"""
    meta = stream_metrics(path)
    if not meta:
        return False, "探不到文件", None
    if expect_dur and abs(meta.get("duration", 0) - expect_dur) > 0.5:
        return False, f"时长对不上（{meta.get('duration'):.2f}s vs 期望 {expect_dur:.2f}s）", None
    if not meta.get("a_codec"):
        return False, "没有音轨", None
    m = measure_loudness(path)
    if not m:
        return False, "量不到响度", None
    i = float(m.get("input_i"))
    tp = float(m.get("input_tp"))
    if abs(i - target) > 1.5:
        return False, f"响度偏离目标 {i:.2f} LUFS（目标 {target}）", i
    if tp > -tp_tol:
        return False, f"真峰 {tp:.2f} dBTP 超过上限 {-tp_tol}", i
    return True, f"I={i} LUFS / TP={tp} dBTP", i


def postprocess_audio(path, target_lufs=DEFAULT_TARGET, tp=DEFAULT_TP,
                      lra=DEFAULT_LRA, out=None, use_eq=True, dry_run=False,
                      verify=True, denoise=None, beautify=True, notch=None):
    """对成片做整片级音频处理。视频流 copy，不重编码画面。

    path    : 成片 mp4
    out     : 输出路径；None = 原地覆盖（先写同目录临时文件，验证通过才替换）
    denoise : 'dfn3' | 'rnnoise' | 'none' | None(自动/读 AUDIO_DENOISE)
    beautify: 齿音抑制 + 轻压缩（人声美化）
    返回 dict：处理前后的响度/真峰值/时长/参数
    """
    if not os.path.exists(path):
        raise FileNotFoundError(path)

    orig_path = path
    _notch_dir = None
    targets = parse_notch(notch) if isinstance(notch, str) else list(notch or [])
    if targets:
        _notch_dir = tempfile.mkdtemp(prefix="notchs-")
        try:
            newp, applied = notch_tones(
                path, targets, out=os.path.join(_notch_dir, "pre" + os.path.splitext(path)[1]))
            if applied:
                path = newp
        except Exception as e:  # noqa: BLE001
            log(f"⚠️ 窄带抑制失败，跳过：{e}")

    mode, why = resolve_denoise(denoise)
    before = measure_loudness(path)
    meta = stream_metrics(path)
    info = {
        "path": path, "before": before, "after": None,
        "target_lufs": target_lufs, "tp": tp, "use_eq": use_eq,
        "denoise": mode, "denoise_reason": why, "beautify": beautify,
        "duration": meta.get("duration"),
    }
    if before:
        log(f"整片响度（处理前）：I={before.get('input_i')} LUFS "
            f"TP={before.get('input_tp')} dBTP LRA={before.get('input_lra')}")
    log(f"降噪档位：{mode}（{why}）")
    pre_af = denoise_chain(mode)
    if dry_run:
        log(f"[dry-run] 滤镜链：{_build_filter(target_lufs, tp, lra, None, use_eq, pre_af, beautify)}")
        return info

    tmp_dir = tempfile.mkdtemp(prefix="audiopost-")
    tmp = os.path.join(tmp_dir, "out.mp4")
    try:
        # DeepFilterNet3 只能吃 wav，先做前置降噪；之后 ffmpeg 只用它的音轨 + 原片画面
        audio_src = path
        audio_inputs = ["-i", path]
        maps = ["-map", "0"]
        if mode in ("dfn3", "rnnoise"):
            try:
                audio_src = (_dfn3_prepass(path, tmp_dir) if mode == "dfn3"
                             else _rnnoise_prepass(path, tmp_dir))
                audio_inputs = ["-i", path, "-i", audio_src]
                maps = ["-map", "0:v:0", "-map", "1:a:0"]
                log(f"{'DeepFilterNet3' if mode == 'dfn3' else 'RNNoise'} 前置降噪完成："
                    f"{os.path.basename(audio_src)}")
            except Exception as e:  # noqa: BLE001
                # 降噪失败不毁片：dfn3 退回 RNNoise，再不行就只做 EQ
                log(f"⚠️ 降噪失败（{e}）——降级")
                if mode == "dfn3" and os.path.exists(RNNOISE_MODEL):
                    try:
                        audio_src = _rnnoise_prepass(path, tmp_dir)
                        audio_inputs = ["-i", path, "-i", audio_src]
                        maps = ["-map", "0:v:0", "-map", "1:a:0"]
                        mode = "rnnoise"
                        info["denoise"] = mode
                        info["denoise_reason"] = f"dfn3 失败回退 RNNoise（{e}）"
                        log("   已回退 RNNoise")
                    except Exception as e2:  # noqa: BLE001
                        mode = "none"; pre_af = ""
                        info["denoise"] = mode
                        info["denoise_reason"] = f"两种降噪都失败（{e2}）——只做 EQ"
                        audio_src = path; audio_inputs = ["-i", path]; maps = ["-map", "0"]
                else:
                    mode = "none"; pre_af = ""
                    info["denoise"] = mode
                    info["denoise_reason"] = f"降噪失败（{e}）——只做 EQ"
                    audio_src = path; audio_inputs = ["-i", path]; maps = ["-map", "0"]

        # 降噪已在 wav 预处理里做过，图里不再挂 arnndn（否则又会 NaN）。
        # 测量链必须与正式链「loudnorm 之前」逐项一致（含 highpass），
        # 否则 measured_* 与实际不符。
        meas_chain = ",".join(["highpass=f=70"]
                              + ([EQ_CHAIN] if use_eq else [])
                              + ([BEAUTIFY_CHAIN] if beautify else []))
        pred = measure_loudness(audio_src, with_eq=meas_chain) or before
        # loudnorm 自己会预测落点（output_i），提前把差值算成第一轮的 volume 补偿，
        # 这样通常一轮就中；跑偏了外层再收敛。
        trim = 0.0
        if pred and pred.get("output_i"):
            try:
                trim = float(target_lufs) - float(pred["output_i"])
            except (TypeError, ValueError):
                trim = 0.0
            trim = max(-MAX_TRIM_DB, min(MAX_TRIM_DB, trim))
            log(f"loudnorm 预测落点 {pred.get('output_i')} LUFS → 首轮补差 {trim:+.2f} dB")

        ok, why_v, got_i = False, "", None
        for attempt in range(1, 4):
            filt = _build_filter(target_lufs, tp, lra, None, use_eq, "", beautify,
                                 trim_db=trim, limit=True)
            log(f"第 {attempt} 轮：volume 补差 {trim:+.2f} dB")
            if os.path.exists(tmp):
                os.remove(tmp)
            cmd = (["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
                   + audio_inputs + maps
                   + ["-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
                      "-ar", "48000", "-movflags", "+faststart", "-af", filt, tmp])
            proc = _run(cmd)
            if proc.returncode != 0 or not os.path.exists(tmp):
                raise RuntimeError(f"ffmpeg 后处理失败: {(proc.stderr or '')[-800:]}")
            if not verify:
                ok, why_v = True, "跳过验证"
                break
            ok, why_v, got_i = _verify(tmp, meta.get("duration"), target_lufs)
            if ok:
                # 过了体检但落点还不够准（末级限幅会啃掉 0.3~0.8dB），继续补
                if got_i is not None and abs(float(target_lufs) - got_i) > LOUD_TOL \
                        and attempt < 3:
                    delta = float(target_lufs) - got_i
                    log(f"   实测 {got_i} LUFS，差 {delta:+.2f} dB，再补一轮")
                    trim = max(-MAX_TRIM_DB, min(MAX_TRIM_DB, trim + delta))
                    continue
                break
            # 只对「响度偏了」做补偿；时长/无音轨这类硬错误补不出来，直接抛
            if got_i is None or "响度偏离" not in why_v:
                raise RuntimeError(f"后处理结果不合格（{why_v}）——保留原片，不替换")
            delta = float(target_lufs) - got_i
            if abs(delta) <= LOUD_TOL:
                raise RuntimeError(f"后处理结果不合格（{why_v}）——保留原片，不替换")
            log(f"   实测 {got_i} LUFS，差 {delta:+.2f} dB，再补一轮")
            trim = max(-MAX_TRIM_DB, min(MAX_TRIM_DB, trim + delta))
        if not ok:
            raise RuntimeError(f"后处理收敛失败（{why_v}）——保留原片，不替换")
        log(f"处理结果自检通过：{why_v}")
        after = measure_loudness(tmp)
        info["after"] = after
        if after:
            log(f"整片响度（处理后）：I={after.get('input_i')} LUFS "
                f"TP={after.get('input_tp')} dBTP LRA={after.get('input_lra')}")
        if out and os.path.abspath(out) != os.path.abspath(orig_path):
            shutil.move(tmp, out)
            info["path"] = out
        else:
            # 原地覆盖：临时文件已验证，先移到同目录再 os.replace（原子）
            same_dir = os.path.join(os.path.dirname(os.path.abspath(orig_path)),
                                    ".audiopost-" + os.path.basename(orig_path))
            shutil.move(tmp, same_dir)
            os.replace(same_dir, orig_path)
            info["path"] = orig_path
        log(f"✅ 音频后处理完成: {info['path']}")
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        if _notch_dir:
            shutil.rmtree(_notch_dir, ignore_errors=True)
    return info


def main():
    import argparse
    ap = argparse.ArgumentParser(description="成片音频整片后处理")
    ap.add_argument("video", help="成片 mp4")
    ap.add_argument("--target", type=float, default=DEFAULT_TARGET, help="目标 LUFS")
    ap.add_argument("--tp", type=float, default=DEFAULT_TP, help="loudnorm 真峰目标")
    ap.add_argument("--out", help="输出路径（默认原地覆盖）")
    ap.add_argument("--no-eq", action="store_true", help="不做人声塑形 EQ")
    ap.add_argument("--no-beautify", action="store_true", help="不做齿音/轻压缩美化")
    ap.add_argument("--denoise", choices=["auto", "dfn3", "rnnoise", "none"], default="auto",
                    help="降噪档位（默认 auto：有 deepFilter 走 DFN3，否则 RNNoise）")
    ap.add_argument("--notch", default="",
                    help='窄带抑制，格式 "2710:6.85-7.95;3158:6.85-7.95"（频率:起-止秒）')
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    info = postprocess_audio(args.video, target_lufs=args.target, tp=args.tp,
                             out=args.out, use_eq=not args.no_eq, dry_run=args.dry_run,
                             denoise=(None if args.denoise == "auto" else args.denoise),
                             beautify=not args.no_beautify, notch=args.notch)
    print(json.dumps(info, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
