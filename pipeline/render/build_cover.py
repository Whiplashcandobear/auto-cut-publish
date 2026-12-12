#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_cover.py — 生成剪映草稿封面（draft_cover.jpg）

样式（对齐用户手动封面基准）：竖屏视频帧 + 大号标题（白字深描边，顶部居中，≤8字/行自动换行）。
**只放标题，不放首句字幕条**（2026-11-09 用户定版：封面要去掉字幕）。剪映草稿封面机制：草稿目录 draft_cover.jpg
+ draft_meta_info.draft_cover（相对名）+ 注册表条目 draft_cover（绝对路径）——由
build_jianying_draft.py --cover 完成落库，本脚本只负责产出图片。

标题来源优先级：
  1. --title 参数
  2. <ws>/2_分析/封面.json  {"title": "...", "time": 秒}（Agent 决策，ASR-only 模式用）
  3. <ws>/1_转录/feishu_script.json 的 title（飞书「选题标题」，文案模式）
  4. 首句字幕文本
帧时间来源：--time（人工硬指定）> 选帧 v2（cover_pick，默认）> 封面.json.time 只当锚点 > 1.0s

智能选帧（select_cover_frame）：固定取"首句字幕开始时间"的帧会拍到视频开头入场动作
（实测 0.07s 帧手伸进画面）。默认改为在开场窗口内多帧采样，按 亮度适中 + 清晰度高 +
中央区域与相邻帧无突变（手/杂物闯入、闭眼、转头都会让中央区域剧烈变化）打分，
选稳定、清晰、无动作闯入的帧。人工可用 --time / 封面.json.time 强制指定（跳过智能选帧）。

用法: python3 build_cover.py <工作区/剪口播> --video <视频路径> [--title T] [--time S]
"""
import json, os, re, shutil, subprocess, sys, argparse, tempfile
try:
    from PIL import Image, ImageFilter, ImageStat, ImageDraw, ImageFont
except ImportError:
    sys.exit("缺少 Pillow，请先安装依赖")

# 睁眼/人脸检测（YuNet，2026-10-24 新增；模型不可用时 face_eye_metrics 返回 None，自动降级）
try:
    import eye_check
except Exception:
    eye_check = None

WS = sys.argv[1] if len(sys.argv) > 1 else ""
FONT_CANDIDATES = [
    ("/System/Library/Fonts/STHeiti Medium.ttc", 0),
    ("/System/Library/Fonts/Hiragino Sans GB.ttc", 1),
    ("/System/Library/Fonts/Hiragino Sans GB.ttc", 0),
]

def read_json(p):
    try: return json.load(open(p, encoding="utf-8"))
    except Exception: return None

def first_cue(ws):
    f = read_json(os.path.join(ws, "3_审核", "subtitles_final.json")) or {}
    cues = f.get("cues") or []
    return (cues[0] if cues else None)

def _frame_metrics(src, t, thumb=160):
    """抽一帧缩略图（灰度），返回 (亮度均值, 边缘方差[清晰度], 中央区域灰度均值)。
    中央区域 = 横向 0.30-0.70、纵向 0.20-0.90（半身像的脸+胸口区，手伸入/转头/闭眼都落在此区）。"""
    from PIL import Image, ImageFilter, ImageStat
    tmp = tempfile.mktemp(suffix=".jpg")
    try:
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", f"{float(t):.2f}", "-i", src,
                        "-frames:v", "1", "-vf", f"scale={thumb}:-2", "-q:v", "3", tmp], check=True)
        img = Image.open(tmp).convert("L")
        w, h = img.size
        central = img.crop((int(w * 0.30), int(h * 0.20), int(w * 0.70), int(h * 0.90)))
        bright = ImageStat.Stat(img).mean[0]
        edges = img.filter(ImageFilter.FIND_EDGES)
        sharp = ImageStat.Stat(edges).var[0]
        cmean = ImageStat.Stat(central).mean[0]
        return bright, sharp, cmean
    finally:
        if os.path.exists(tmp):
            try: os.unlink(tmp)
            except Exception: pass

def select_cover_frame(src, anchor, window=6.0, step=0.5, skip_head=0.3):
    """开场窗口内选"稳定、清晰、无动作闯入、睁眼"的封面帧。

    窗口 = [anchor+skip_head, anchor+skip_head+window]，步进 step。
    评分 = 清晰度 - 12*中央突变(与相邻帧中央灰度差之和) - 0.5*|t-anchor|（内容起点优先）。
    亮度过滤 [50, 210]（过曝/过暗不要）。
    **睁眼/人脸硬过滤（2026-10-24，eye_check.py）**：闭眼对中央突变判据不敏感
    （实测闭眼帧 1.30s 中央突变仅 1.7 仍被选中）。启用 YuNet 人脸+眼部关键点检测：
      1) 检不出人脸（低头/闭眼/转头/入画/手挡）→ 帧淘汰
      2) 眼部关键点邻域边缘 < 0.3×候选最大值（闭眼/眨眼/镜片挡）→ 帧淘汰
      3) 全部被过滤时逐级放宽（0.15×max → 不过滤），宁可降级也不崩
    模型不可用（无 onnx/加载失败）→ 跳过过滤走原逻辑（向后兼容）。
    返回 (选帧时间, 亮度, 清晰度, 中央突变和, 候选帧数)。全部失败回退 anchor。"""
    ts = sorted(set([round(max(0.0, anchor + skip_head + i * step), 2)
                     for i in range(int(window / step) + 1)]))
    cands = []
    for t in ts:
        try:
            m = _frame_metrics(src, t)
            if m is not None: cands.append((t, m))
        except Exception:
            continue
    if not cands:
        return anchor, 0.0, 0.0, 0.0, 0

    # ── 睁眼/人脸检测（eye_check）──
    # 模型可用 → 每帧加 (face_ok, eye_edge)；不可用 → 全 None，跳过过滤
    fe_by_t = {}
    if eye_check is not None and eye_check.available():
        for t, _ in cands:
            tmp = None
            try:
                tmp = tempfile.mktemp(suffix=".jpg")
                subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", f"{float(t):.2f}",
                                "-i", src, "-frames:v", "1", "-q:v", "2", tmp], check=True)
                img = Image.open(tmp)
                import numpy as _np
                frame = _np.array(img.convert("RGB"))[:, :, ::-1].copy()  # PIL→BGR
                fe = eye_check.face_eye_metrics(frame)
                if fe is not None: fe_by_t[t] = fe
            except Exception:
                pass
            finally:
                if tmp is not None and os.path.exists(tmp):
                    try: os.unlink(tmp)
                    except Exception: pass

    pool = [c for c in cands if 50 <= c[1][0] <= 210] or cands
    if fe_by_t:
        # 候选按 "有人脸" 过滤（没检到人脸 = 闭眼/低头/转头/入画，一律不用）
        pool_t = {c[0] for c in pool}
        face_ok = [c for c in pool if c[0] in fe_by_t]
        if face_ok:
            pool = face_ok
            pool_t = {c[0] for c in pool}
        eye_vals = [fe_by_t[t][2] for t in fe_by_t if t in pool_t]
        eye_max = max(eye_vals) if eye_vals else 1.0
        for thr in (0.3, 0.15):
            keep = [c for c in pool if fe_by_t.get(c[0], (0, 0, 0))[2] >= eye_max * thr]
            if keep:
                pool = keep
                break

    scored = []
    for i, (t, (b, s, cm)) in enumerate(pool):
        d_prev = abs(cm - pool[i - 1][1][2]) if i > 0 else 0.0
        d_next = abs(cm - pool[i + 1][1][2]) if i < len(pool) - 1 else 0.0
        stab = d_prev + d_next
        score = s - 12.0 * stab - 0.5 * abs(t - anchor)
        scored.append((score, t, b, s, stab))
    scored.sort(key=lambda x: -x[0])
    return scored[0][1], scored[0][2], scored[0][3], scored[0][4], len(cands)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("ws"); ap.add_argument("--video"); ap.add_argument("--title")
    ap.add_argument("--time", type=float)
    ap.add_argument("--color", default="橙", choices=["橙", "黄", "白"],
                    help="标题配色（对齐手动封面基准：橙 #FF7300 / 黄 #F7F57A，均黑描边）")
    ap.add_argument("--title-pos", default="下", choices=["下", "中", "上"],
                    help="标题位置（口播半身像默认『下』：下巴以下胸口位，不挡脸；『中』居中压脸，仅全景类用）")
    a = ap.parse_args()
    ws = a.ws.rstrip("/")

    cover_cfg = read_json(os.path.join(ws, "2_分析", "封面.json")) or {}
    feishu = read_json(os.path.join(ws, "1_转录", "feishu_script.json")) or {}
    cue = first_cue(ws)

    title = a.title or cover_cfg.get("title") or feishu.get("title") or (cue or {}).get("text") or ""
    title = " ".join(str(title).split())
    if not title:
        print("❌ 无可用封面标题（--title / 封面.json / 飞书标题 / 首句均空）"); sys.exit(1)
    # 封面标题口径（2026-11-09）：第一人称、≤14 字、不许「她/他」式第三人称转述。
    # 只告警不改字：飞书选题标题是第三视角，硬改会改坏语义，交给人/Agent 重写。
    _t = "".join(title.split())
    if re.search(r"[她他]", _t) or len(_t) > 14:
        _why = []
        if re.search(r"[她他]", _t): _why.append("出现第三人称（她/他）")
        if len(_t) > 14: _why.append(f"{len(_t)} 字 > 14")
        print(f"⚠️ 封面标题可能不合口径：{'；'.join(_why)}｜当前：{title}")
        print("   改法：写 2_分析/封面.json 的 title（第一人称、≤14 字），或用 --title 指定")
    src = a.video
    if not src or not os.path.exists(src):
        print("❌ 需要 --video"); sys.exit(1)
    # 2026-11-09：封面.json 的 time 从「命令」降级成「锚点偏好」。
    # 老逻辑只要写了 time 就直接抽帧、跳过智能选帧 —— 实测就锁死在一张半闭眼+微张嘴的帧上。
    # --time 仍算人工硬指定，必须照办。
    if a.time is not None:
        t = float(a.time)
        frame_src = "参数（硬指定）"
    else:
        anchor = cover_cfg.get("time")
        if anchor is None:
            anchor = (cue or {}).get("start", 1.0)
            frame_src = "选帧v2（无锚点，用首句起点）"
        else:
            frame_src = "选帧v2（封面.json 的 time 作锚点）"
        try:
            import cover_pick
            r = cover_pick.pick(src, float(anchor),
                                sheet_out=os.path.join(ws, "3_审核", "封面候选.jpg"))
            t = r["time"]
            frame_src += "：" + r["reason"]
        except Exception as e:
            t, br, sh, st, n = select_cover_frame(src, float(anchor))
            frame_src = f"选帧v1 兜底 {t:.2f}s（v2 不可用：{e}）"
    t = float(t)

    out = os.path.join(ws, "3_审核", "draft_cover.jpg")
    frame_out = os.path.join(ws, "3_审核", "cover_frame.jpg")   # 干净背景帧（嵌套封面子草稿用，无字）
    os.makedirs(os.path.dirname(out), exist_ok=True)
    # 1) 抽帧
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", f"{float(t):.2f}", "-i", src,
                    "-frames:v", "1", "-q:v", "2", frame_out], check=True)
    shutil.copyfile(frame_out, out)

    # 2) PIL 叠字
    from PIL import Image, ImageDraw, ImageFont
    img = Image.open(out).convert("RGB")
    W, H = img.size
    font_path, font_idx = next((p, i) for p, i in FONT_CANDIDATES if os.path.exists(p))

    def draw_block(text, size, y_top_ratio, fill, stroke, stroke_w, chars_per_line=None, line_gap=1.25):
        f = ImageFont.truetype(font_path, size, index=font_idx)
        d = ImageDraw.Draw(img)
        # 换行：显式优先 chars_per_line
        if chars_per_line:
            lines = [text[i:i+chars_per_line] for i in range(0, len(text), chars_per_line)]
        else:
            lines, cur = [], ""
            for ch in text:
                if d.textlength(cur + ch, font=f) > W * 0.86: lines.append(cur); cur = ch
                else: cur += ch
            if cur: lines.append(cur)
        lh = int(size * line_gap)
        y = int(H * y_top_ratio)
        for ln in lines:
            w = d.textlength(ln, font=f)
            d.text(((W - w) / 2, y), ln, font=f, fill=fill,
                   stroke_width=stroke_w, stroke_fill=stroke)
            y += lh
        return y

    # 大标题：橙/黄大号字 + 黑描边，竖直居中（对齐手动封面基准 ref_960b/ref_3ccd）
    #   实测基准：字号≈W/10.5，行高 1.3，块中心≈H*0.47，按像素宽 ≤0.92W 换行
    #   标点规则（Skill 定版 2026-10-13）：标题不带标点——句末标点→换行，句内标点→空格
    segs = re.sub(r"[。！？；]+", "\n", title)
    segs = re.sub(r"[，、：,:]", " ", segs)
    segs = [x.strip() for ln in segs.split("\n") for x in [ln.strip()] if x.strip()]
    palette = {"橙": (255, 115, 0), "黄": (247, 245, 122), "白": (255, 255, 255)}
    title_size = int(W / 10.5)
    f = ImageFont.truetype(font_path, title_size, index=font_idx)
    d0 = ImageDraw.Draw(img)
    def _pack(ln):
        # 短语优先：空格（原句内标点）是天然断行点，按短语贪心装行；超宽短语再按字切
        out = []
        for phrase in ln.split(" "):
            ph = phrase.strip()
            if not ph: continue
            if out and d0.textlength(out[-1] + " " + ph, font=f) <= W * 0.92:
                out[-1] += " " + ph
            elif out and d0.textlength(ph, font=f) <= W * 0.92:
                out.append(ph)
            elif out:
                out[-1] and None
                out.extend(_wrap(ph)); out = [x for x in out]  # 短语本身超宽：末行已装，剩余按字切
                out = [x for x in out if x]
            else:
                out.extend(_wrap(ph))
        return [x for x in out if x]
    def _wrap(ln):
        out, cur = [], ""
        for ch in ln:
            if d0.textlength(cur + ch, font=f) > W * 0.92: out.append(cur); cur = ch
            else: cur += ch
        out.append(cur); return out
    while title_size > 40:  # 自适应：最宽行 ≤0.92W
        if max(d0.textlength(x, font=f) for ln in segs for x in _pack(ln)) <= W * 0.92: break
        title_size -= 4
        f = ImageFont.truetype(font_path, title_size, index=font_idx)
    lines = [x for ln in segs for x in _pack(ln)]
    lh = int(title_size * 1.3)
    block_h = lh * len(lines)
    # 位置：口播半身像的脸在上 1/3~1/2（眼线≈25-30%H），标题默认放下巴以下（块中心≈0.66H）
    #   ——不挡脸=个人 IP 封面的信任钩子（观众靠脸认人），居中压脸仅适合全景/场景类封面
    center = {"下": 0.655, "中": 0.47, "上": 0.15}[a.title_pos]
    y = int(H * center - block_h / 2)
    if y < int(H * 0.04): y = int(H * 0.04)          # 上：贴顶安全边距
    d = ImageDraw.Draw(img)
    for ln in lines:
        w = d.textlength(ln, font=f)
        d.text(((W - w) / 2, y), ln, font=f, fill=palette[a.color],
               stroke_width=max(4, title_size // 8), stroke_fill=(0, 0, 0))
        y += lh
    title_bottom = y / H
    # 2026-11-09 去掉底部「首句字幕条」（用户：封面要去掉字幕）。
    # 那行字是正文第一句，和标题重复占地方，还把标题顶得离脸更近；封面只留标题。
    # title_bottom 仍算出来，留给需要判断排版余量的地方用。

    img.save(out, quality=90)
    # 元数据：草稿端嵌套封面（剪映从子草稿重渲染封面的机制）需要干净帧+净化标题
    meta_out = {"title": " ".join(re.sub(r"[。！？；，、：,:]", " ", title).split()),
                "color": a.color, "time": float(t), "title_pos": a.title_pos}
    open(os.path.join(ws, "3_审核", "cover_meta.json"), "w").write(json.dumps(meta_out, ensure_ascii=False, indent=1))
    print(f"✅ 封面已生成: {out}")
    print(f"   标题: {title!r} | 位置: {a.title_pos} | 配色: {a.color} | 帧: {float(t):.2f}s | 帧来源: {frame_src}")
    print(f"   标题来源: "
          f"{'参数' if a.title else '封面.json' if cover_cfg.get('title') else '飞书标题' if feishu.get('title') else '首句'}")

if __name__ == "__main__":
    main()
