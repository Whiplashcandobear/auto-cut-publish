#!/usr/bin/env python3
"""
边界自动修正器：在 build_concat_timeline 之前运行，自动修正 subtitles_final.json 里的 keeps。

策略（保守，只在明显切错时调整）：
- keep start：如果切点处RMS > 阈值（切在语音中间），往后找RMS下降后的下一个上升沿
- keep end：如果切点处RMS > 阈值（切在语音中间），往前找RMS下降沿
- 每次调整不超过0.2s，避免切太多
- 2026-10-29 词边界保护：切点已在词起点就不动；新 start/end 必须落在词边界，
  否则会把轻声单音节词（如"不"）的开头切掉——实测"不就是"的"不"字起点被推到字中间。
"""
import json, subprocess, struct, sys, os, math, tempfile, glob

def get_rms(video, t, window=0.02):
    """获取时间点t处的RMS（取前后window的平均值）"""
    wav_path = tempfile.mktemp(suffix=".wav", prefix="_rms_")
    subprocess.run([
        "ffmpeg", "-y", "-ss", str(max(0,t-window)), "-to", str(t+window),
        "-i", video, "-vn", "-acodec", "pcm_s16le", wav_path
    ], capture_output=True)
    if not os.path.exists(wav_path):
        return 0
    import wave
    try:
        with wave.open(wav_path, 'r') as w:
            n = w.getnframes(); ch = w.getnchannels(); rate = w.getframerate()
            data = w.readframes(n)
    except:
        return 0
    samples = struct.unpack(f'<{n*ch}h', data)
    left = samples[0::ch]
    if not left:          # t 落在音频末尾/文件之外时 ffmpeg 输出 0 帧，避免除零崩掉整轮边界审查
        os.unlink(wav_path)
        return 0
    rms = math.sqrt(sum(s*s for s in left)/len(left))
    os.unlink(wav_path)
    return rms

def get_rms_curve(video, start, end, hop=0.005):
    wav_path = tempfile.mktemp(suffix=".wav", prefix="_edge_")
    subprocess.run([
        "ffmpeg", "-y", "-ss", str(max(0,start)), "-to", str(end),
        "-i", video, "-vn", "-acodec", "pcm_s16le", wav_path
    ], capture_output=True)
    if not os.path.exists(wav_path):
        return [], []
    import wave
    try:
        with wave.open(wav_path, 'r') as w:
            n = w.getnframes(); ch = w.getnchannels(); rate = w.getframerate()
            data = w.readframes(n)
    except:
        return [], []
    samples = struct.unpack(f'<{n*ch}h', data)
    left = samples[0::ch]
    chunk = int(rate * hop)
    times, rms_vals = [], []
    for i in range(0, len(left), chunk):
        seg = left[i:i+chunk]
        if len(seg) < chunk*0.5: continue
        r = math.sqrt(sum(s*s for s in seg) / len(seg))
        times.append(max(0,start) + i / rate)
        rms_vals.append(r)
    os.unlink(wav_path)
    return times, rms_vals

def fix_start(video, old_start, word_starts=None, word_ends=None):
    """如果切点处RMS很高（切在语音中间），往后找RMS最低点。
    2026-10-29 词边界保护：old_start 已在词起点就不动；new_start 必须落在词边界。"""
    # 词边界保护：如果 old_start 已经在某个词的起点（±0.02），这是正常切点，不动
    if word_starts and any(abs(old_start - ws) < 0.02 for ws in word_starts):
        return old_start, False
    rms_here = get_rms(video, old_start)
    if rms_here < 2000:  # 切点处安静，正常
        return old_start, False
    # 切点处有声音，往后找RMS最低点（0.15s内）
    ts, rs = get_rms_curve(video, old_start, old_start + 0.2)
    if not ts: return old_start, False
    # 找最低点
    min_idx = min(range(len(rs)), key=lambda i: rs[i])
    new_start = ts[min_idx]
    # 只调整最多0.15s
    if new_start - old_start > 0.15:
        new_start = old_start + 0.15
    if abs(new_start - old_start) < 0.01:
        return old_start, False
    # 词边界保护：new_start 必须落在某个词的起点附近（±0.03），否则会切进字中间
    if word_starts:
        if not any(abs(new_start - ws) < 0.03 for ws in word_starts):
            return old_start, False
    return round(new_start, 3), True

def fix_end(video, old_end, word_starts=None, word_ends=None):
    """如果切点处RMS很高（切在语音中间），往前找RMS最低点。
    2026-10-26 修复：确认最低点之后是「真静音」而非字中间低谷——
    若最低点后0.1s内RMS再次上升到切点附近水平，说明这是字中间低谷，不是字结束点，不调整。
    2026-10-29 词边界保护：old_end 已在词尾就不动；new_end 必须落在词边界。"""
    # 词边界保护：如果 old_end 已经在某个词的结尾（±0.02），这是正常切点，不动
    if word_ends and any(abs(old_end - we) < 0.02 for we in word_ends):
        return old_end, False
    rms_here = get_rms(video, old_end)
    if rms_here < 2000:
        return old_end, False
    ts, rs = get_rms_curve(video, old_end - 0.2, old_end + 0.1)
    if not ts: return old_end, False
    # 在 old_end 之前的窗口内找最低点
    before_idx = [i for i,t in enumerate(ts) if t <= old_end]
    if not before_idx: return old_end, False
    min_idx = min(before_idx, key=lambda i: rs[i])
    new_end = ts[min_idx]
    # 2026-10-26 护栏：确认最低点之后（old_end 方向）RMS 持续低于切点处的 30%，
    # 否则这是字中间低谷（如四川话 q-íng 中间有低谷），不是字结束点，不调整。
    post_vals = [rs[i] for i,t in enumerate(ts) if t > new_end + 0.02 and t <= old_end]
    if post_vals:
        post_max = max(post_vals)
        if post_max > rms_here * 0.3:
            # 最低点后仍有明显语音——这是字中间，不是结束点，不切
            return old_end, False
    if old_end - new_end > 0.15:
        new_end = old_end - 0.15
    if abs(new_end - old_end) < 0.01:
        return old_end, False
    # 词边界保护：new_end 必须落在某个词的结尾附近（±0.03），否则会切进字中间
    if word_ends:
        if not any(abs(new_end - we) < 0.03 for we in word_ends):
            return old_end, False
    return round(new_end, 3), True

def main():
    if len(sys.argv) < 3:
        print("用法: review_boundaries.py <subtitles_final.json> <video_path>")
        sys.exit(1)
    keeps_path = sys.argv[1]
    video = sys.argv[2]

    with open(keeps_path) as f:
        data = json.load(f)
    keeps = data['keeps']

    # 2026-10-29 加载词级时间戳，做词边界保护
    # subtitles_final.json 在 <workspace>/3_审核/，words 在 <workspace>/1_转录/subtitles_words.json
    word_starts, word_ends = [], []
    workspace = os.path.dirname(os.path.dirname(os.path.abspath(keeps_path)))
    words_path = os.path.join(workspace, "1_转录", "subtitles_words.json")
    if os.path.exists(words_path):
        with open(words_path) as wf:
            words = json.load(wf)
        for w in words:
            if not w.get('isGap', False) and w.get('text', '').strip():
                word_starts.append(w['start'])
                word_ends.append(w['end'])

    adjustments = []
    for i, k in enumerate(keeps):
        # 修start
        new_start, changed = fix_start(video, k['start'], word_starts, word_ends)
        if changed:
            adjustments.append(f"keep[{i}] start: {k['start']:.3f} -> {new_start:.3f}")
            k['start'] = new_start
        # 修end
        new_end, changed = fix_end(video, k['end'], word_starts, word_ends)
        if changed:
            adjustments.append(f"keep[{i}] end:   {k['end']:.3f} -> {new_end:.3f}")
            k['end'] = new_end

    if adjustments:
        with open(keeps_path, 'w') as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        print(f"边界修正完成，调整 {len(adjustments)} 处：")
        for a in adjustments:
            print(f"  {a}")
    else:
        print("边界审查完成，无需调整。")

if __name__ == '__main__':
    main()
