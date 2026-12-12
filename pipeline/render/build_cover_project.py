#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_cover_project.py — 封面编辑项目（Concat GUI 版「编辑封面」）

复刻剪映导出页「编辑封面改文字层」的体验：把封面帧作为图片素材、封面标题作为
【真文字层】摆进一个 1080x1920 的小项目——用户在 Concat.app 最近列表打开它，
直接改字/字体/颜色/位置（所见即所得），改完保存，再用 --extract 抽帧出封面成品。

两个模式：
  默认        建/重建封面编辑项目（读 封面.json 的 title/time，或 --title/--time 覆盖）
  --extract   从封面编辑项目抽帧出成品（preview.frame → PNG → JPG），写回
              <ws>/3_审核/draft_cover.jpg（可选 --out 再复制一份）

封面帧取自 --video（应传美颜后的视频，与成片视觉一致）。

用法:
  python3 build_cover_project.py <工作区/剪口播> --video <美颜视频> [--title T] [--time S]
  python3 build_cover_project.py <工作区/剪口播> --extract [--out <封面.jpg>] [--4k]
"""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time

try:
    from PIL import Image
except ImportError:
    Image = None

# 睁眼/人脸检测（YuNet，2026-10-24 新增；模型不可用时 face_eye_metrics 返回 None，自动降级）
try:
    import eye_check
except Exception:
    eye_check = None

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))
from concat_rpc import OneshotRpc, RpcError  # noqa: E402

DEFAULT_CLI = os.path.join(
    os.environ.get("CONCAT_SRC", os.path.expanduser("~/project/Concat")),
    "src", "target", "release", "concat-cli",
)
# 命名约定（2026-10-16 定版）：类型前缀命名，GUI 最近列表一眼区分——
# 成片 = build_concat_timeline --name "成片_<标题>"
# 封面 = build_cover_project  --name "封面_<标题>"
# 默认名仅用于手动单跑。
DEFAULT_PROJECT_NAME = "封面编辑"
ORANGE, YELLOW, WHITE = "#FF7300", "#F7F57A", "#FFFFFF"


def log(m):
    print(f"· {m}", flush=True)


def read_json(p):
    try:
        return json.load(open(p, encoding="utf-8"))
    except Exception:
        return None


def title_lines(title):
    """标题 → 行列表：句末标点（。！？；）与句内标点（，、：）都断行并去除标点
    （对齐 PIL 版封面的两行大字效果；GUI 里用户可再手调）。"""
    for ch in "。！？；，、：":
        title = title.replace(ch, "\n")
    return [ln.strip() for ln in title.split("\n") if ln.strip()]


def first_cue_text(ws):
    fin = read_json(os.path.join(ws, "3_审核", "subtitles_final.json")) or {}
    cues = fin.get("cues") or []
    return cues[0]["text"] if cues else ""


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
    fe_by_t = {}
    if eye_check is not None and eye_check.available() and Image is not None:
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


def check_cover_title(title):
    """封面标题口径（2026-11-09 用户定版）：第一人称、≤14 字、不许「她/他」式第三人称转述。
    只告警不改字——飞书选题标题是第三视角写的，硬改会改坏语义，交给人/Agent 重写。"""
    t = "".join(str(title).split())
    bad = []
    if re.search(r"[她他]", t):
        bad.append("出现第三人称（她/他）——封面要用她自己的口吻")
    if len(t) > 14:
        bad.append(f"{len(t)} 字，超过建议的 14 字")
    if bad:
        print(f"⚠️ 封面标题可能不合口径：{'；'.join(bad)}")
        print(f"   当前：{title}")
        print("   改法：写 2_分析/封面.json 的 title（第一人称、≤14 字），或 --title 直接指定")


def resolve_title_time(ws, args):
    cov = read_json(os.path.join(ws, "2_分析", "封面.json")) or {}
    title = args.title or cov.get("title")
    time_s = args.time if args.time is not None else cov.get("time")
    if not title:
        feishu = read_json(os.path.join(ws, "1_转录", "feishu_script.json")) or {}
        title = feishu.get("title")
    if not title:
        title = first_cue_text(ws)
    if not title:
        raise SystemExit("标题来源全空：--title / 封面.json / 飞书标题 / 首句字幕均无")
    check_cover_title(title)
    # 2026-11-09：选帧改走 cover_pick（v2）。封面.json 的 time 只当锚点偏好，
    # 不再"写了就照办"——实测那条片子被锁在 3.0s 的半闭眼帧上。
    # --time 仍是人工硬指定。
    if args.time is not None:
        return title, float(args.time)
    fin = read_json(os.path.join(ws, "3_审核", "subtitles_final.json")) or {}
    cues = fin.get("cues") or []
    anchor = time_s if time_s is not None else (cues[0]["start"] if cues else 1.0)
    try:
        import cover_pick
        r = cover_pick.pick(args.video, float(anchor),
                            sheet_out=os.path.join(ws, "3_审核", "封面候选.jpg"))
        print(f"· 封面选帧v3：{r['reason']}")
        return title, float(r["time"])
    except Exception as e:
        print(f"· ⚠️ 选帧v2 不可用（{e}），退回 v1")
        t, br, sh, st, n = select_cover_frame(args.video, float(anchor))
        print(f"· 封面智能选帧v1: {t:.2f}s（anchor {float(anchor):.2f}s；亮度{br:.0f} "
              f"清晰度{sh:.0f} 中央突变{st:.1f}；{n} 候选）")
        return title, float(t)


def extract_frame(video, time_s, out_jpg):
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-ss", str(time_s), "-i", video,
         "-frames:v", "1", "-q:v", "2", out_jpg],
        check=True)


def build_project(ws, args, title, time_s):
    rpc = OneshotRpc(args.cli)
    try:
        ver = rpc.call("version")
        log(f"Concat API {ver.get('apiVersion')} / {ver.get('concat')}（oneshot）")

        # 1) 抽封面帧（美颜视频）→ 3_审核/cover_frame.jpg
        frame_jpg = os.path.join(ws, "3_审核", "cover_frame.jpg")
        extract_frame(args.video, time_s, frame_jpg)
        log(f"封面帧已抽: {frame_jpg}（@ {time_s}s）")

        # 2) 建项目（1080x1920，与成片同比例；命名=--name，批量时与成片共用标题前缀）
        project_name = args.name or DEFAULT_PROJECT_NAME
        location = os.path.join(ws, "3_审核")
        os.makedirs(location, exist_ok=True)
        proj_path = os.path.join(location, project_name)
        try:
            rpc.call("project.create", location=location, name=project_name,
                     video={"width": 1080, "height": 1920, "rateNum": 30,
                            "rateDen": 1, "colorSpace": "sdr"})
        except RpcError as e:
            if "already exists" not in str(e):
                raise
            # 2026-11-09：老逻辑是「open 复用」，但复用之后下面还会再 addClip + addTextClip 一遍，
            # 于是重出一次就叠一层：旧封面帧还在（而且可能是上一版选帧），新帧盖在上面，
            # 文字层也叠两层（描边变粗）。封面项目和成片项目一样是管线产物，
            # 一律移走重建——成片项目早就这么干了（见 build_concat_timeline.py 的同款注释）。
            bak = proj_path + ".bak-" + time.strftime("%Y%m%d-%H%M%S")
            try:
                os.rename(proj_path, bak)
                log(f"封面项目已存在，移走旧工程重建（备份: {bak}）")
            except OSError as e2:
                log(f"⚠️ 移走旧封面项目失败（{e2}），改为复用——可能出现双层封面/双层文字")
            rpc.call("project.create", location=location, name=project_name,
                     video={"width": 1080, "height": 1920, "rateNum": 30,
                            "rateDen": 1, "colorSpace": "sdr"})
        log(f"项目就位: {proj_path}（自动进 GUI 最近列表）")

        # 3) 封面帧 → 图片素材铺底（2s）
        mv = rpc.call("media.import", path=proj_path, file=frame_jpg)
        mid = mv.get("createdId")
        av = rpc.call("edit.apply", path=proj_path, command={
            "op": "addClip", "mediaId": mid, "trackId": "T1", "start": 0})
        clip_id = av.get("createdId")
        # 图片素材若默认时长不是 2s，裁齐
        view = rpc.call("project.get", path=proj_path)
        tl = view["project"]["timelines"][0]
        clip = next(c for c in tl["clips"] if c["id"] == clip_id)
        over = clip["duration"] - 2.0
        if abs(over) > 0.01:
            rpc.call("edit.apply", path=proj_path, command={
                "op": "trimClip", "clipId": clip_id, "edge": "end", "delta": -over})
        log(f"封面帧上轨: {clip['kind']}（裁至 2s）")

        # 4) 标题 = 真文字层（橙字黑描边，位置『下』≈块中心 66%H，不挡脸）
        #    fontSize 0.075(GUI 7.5) 偏大，2026-10-16 默认改为 0.07(GUI 7)
        lines = title_lines(title)
        # 字号按「最长一行」反推（2026-11-11）：fontSize 是相对画布**高度**的比例，
        # CJK 一个字宽≈字号，所以一行最多装 0.88*宽/高 个字。
        # 原来写死 0.07，10 字标题（「卵巢癌中晚期14年了」）渲染出来左右都切边、
        # 「了」还折到第二行——分行断好的短标题没问题，长标题必炸。
        # 这里按最长一行缩字号，短标题不受影响（≤6 字仍是 0.07）。
        _longest = max((len(ln) for ln in lines), default=0)
        _fs = 0.07 if not _longest else min(0.07, 0.88 * 1080 / (_longest * 1920))
        if _fs < 0.07:
            log(f"标题最长 {_longest} 字 → 字号自适应 0.07 → {_fs:.4f}（避免左右切边）")
        rpc.call("edit.apply", path=proj_path, command={
            "op": "addTextClip", "above": True, "start": 0, "duration": 2.0,
            "offsetY": 0.16,
            "style": {"content": "\n".join(lines), "fontFamily": "PingFang SC",
                      "fontSize": round(_fs, 4), "fontWeight": 900, "color": ORANGE,
                      "align": "center", "shadow": False,
                      "strokeColor": "#000000", "strokeWidth": 0.006}})
        # 5) 2026-11-09 去掉「首句字幕条」（用户：封面要去掉字幕）。
        # 原来这里会再加一行白字首句，和标题重复、把版面挤到脸上；封面只留标题。
        rpc.call("project.save", path=proj_path)
        marker = {"path": proj_path, "name": project_name, "title": title,
                  "time": time_s, "video": os.path.abspath(args.video)}
        json.dump(marker, open(os.path.join(ws, "3_审核", "cover_project.json"),
                               "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        log(f"完成：标题 {len(lines)} 行真文字层（无字幕条）。"
            f"在 Concat.app 打开「{project_name}」改字，改完跑 --extract 出成品")
    finally:
        rpc.close()


def extract_cover(ws, args):
    marker = read_json(os.path.join(ws, "3_审核", "cover_project.json"))
    if not marker:
        raise SystemExit("找不到 3_审核/cover_project.json——先跑默认模式建封面项目")
    proj_path = marker["path"]
    rpc = OneshotRpc(args.cli)
    try:
        rpc.call("project.open", path=proj_path)
        png = os.path.join(ws, "3_审核", "draft_cover.png")
        kw = {"path": proj_path, "time": 0.5, "output": png}
        if args.four_k:
            kw.update(width=2160, height=3840)
        rpc.call("preview.frame", **kw)
        # close 不保存：GUI 里的手动编辑已由用户自己保存，这里只读不写
        rpc.call("project.close", path=proj_path, save=False)
    finally:
        rpc.close()
    jpg = os.path.join(ws, "3_审核", "draft_cover.jpg")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", png,
                    "-q:v", "2", jpg], check=True)
    os.remove(png)
    log(f"封面成品: {jpg}" + ("（4K）" if args.four_k else ""))
    if args.out:
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", png if os.path.exists(png) else jpg,
                        "-q:v", "2", args.out], check=True)
        log(f"已复制: {args.out}")


def main():
    ap = argparse.ArgumentParser(description="封面编辑项目（Concat GUI 版编辑封面）")
    ap.add_argument("ws")
    ap.add_argument("--video", help="美颜后视频（抽封面帧用）")
    ap.add_argument("--title")
    ap.add_argument("--time", type=float)
    ap.add_argument("--name", default=DEFAULT_PROJECT_NAME,
                    help="封面项目名；run_cut.sh 自动传「封面_<标题>」（前缀一眼区分成片「成片_<标题>」）")
    ap.add_argument("--extract", action="store_true",
                    help="从封面编辑项目抽帧出成品（GUI 改完后跑）")
    ap.add_argument("--out", help="extract 时额外复制一份到该路径")
    ap.add_argument("--4k", dest="four_k", action="store_true",
                    help="extract 时输出 2160x3840")
    ap.add_argument("--cli", default=DEFAULT_CLI)
    args = ap.parse_args()
    ws = os.path.abspath(args.ws)
    if args.extract:
        extract_cover(ws, args)
        return
    if not args.video:
        raise SystemExit("建项目模式需要 --video（美颜后的视频）")
    title, time_s = resolve_title_time(ws, args)
    log(f"标题: {title} | 帧: {time_s}s（来源：--title/--time 或 封面.json）")
    build_project(ws, args, title, time_s)


if __name__ == "__main__":
    main()
