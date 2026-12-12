#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
finalize_concat.py — 交付打包：成片 + 封面 → 同一个文件夹（类剪映导出）

用户在 Concat GUI 里改完成片/封面并保存后，一条命令产出交付包：
  <out>/<项目名>_4K.mp4   （export.run 无头渲染，4K=2160x3840 竖屏；--1080p 可选）
  <out>/封面.jpg          （封面项目 preview.frame 抽帧，带上用户的手改；4K 跟随视频）

分工说明：GUI 导出对话框的分辨率只有源分辨率档（1080x1920），4K 上采样由本脚本
经 export.run 的目标宽高完成——用户在 GUI 只管改，4K 交给 Agent/管线。

成片出来后再走一道**音频整片后处理**（audio_post.py）：EQ 塑形 + 响度归一化到
-15 LUFS + 真峰控制。响度不能在 clip 上做（逐段归一化，见 audio_post.py 头注），
必须在混音之后整片做。视频流 copy，不重编码画面。

用法:
  python3 finalize_concat.py --project <成片项目路径> --out <输出文件夹> \
      [--cover-project <封面项目路径>] [--cover <现成封面.jpg>] \
      [--1080p] [--codec hevc|h264] [--crf 18] [--name <交付名>] \
      [--audio-lufs -15] [--no-ten-bit] [--no-audio-post]
注意：GUI 里有未保存的改动请先保存（本脚本只读磁盘上的项目状态）。
"""
import argparse
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))
from concat_rpc import OneshotRpc, RpcError, make_rpc  # noqa: E402
from audio_post import postprocess_audio  # noqa: E402

# API 契约版本：0.2 是当前管线依赖的形状（方法名 + 参数语义）。
# 引擎换版本后这个值变了 = 契约变了 = 本脚本的调用可能读错字段 → 直接停，
# 不要"试试看"。实测 0.2.9 / 0.2.10 都是 0.2。
REQUIRED_API_VERSION = "0.2"

DEFAULT_CLI = os.path.join(
    os.environ.get("CONCAT_SRC", os.path.expanduser("~/project/Concat")),
    "src", "target", "release", "concat-cli",
)


def log(m):
    print(f"· {m}", flush=True)


def export_film(rpc, proj_path, out_mp4, w, h, codec, crf,
                ten_bit=True, rate=None):
    """导出成片。

    rate：项目时间线的帧率（rateNum/rateDen）。**必须显式传给 export.run**——
    源片往往是 VFR（手机/微信直出，r_frame_rate 可能是 359/12 这种怪值），
    不锁帧率就会原样继承到成片（实测 11-08 那条成片 29.92fps），
    平台二次编码时会重采样、掉帧。
    ten_bit：HEVC 10bit。肤色渐变和暗部在 8bit 下容易出色带，文件只大 10~15%。
    """
    rpc.call("project.open", path=proj_path)
    if not rate:
        rate = project_rate(rpc, proj_path)
        if rate:
            log(f"帧率锁定 {rate[0]}/{rate[1]}（{rate[0] / rate[1]:.3f}fps）")
    spec = {"width": w, "height": h, "codec": codec, "crf": crf, "preset": "medium",
            "tenBit": bool(ten_bit), "colorRange": "limited"}
    if rate:
        spec["rateNum"], spec["rateDen"] = rate
    started = rpc.call("export.run", path=proj_path, output=out_mp4, **spec)
    job = started["job"]
    state, params = rpc.wait_job(job, on_progress=lambda p: log(
        f"  渲染 {p.get('stage')} {p.get('frame')}/{p.get('total')}"))
    rpc.call("project.close", path=proj_path, save=False)
    if state != "done":
        raise SystemExit(f"❌ 成片导出失败: {params}")
    log(f"✅ 成片: {out_mp4}")
    return spec


def project_rate(rpc, proj_path):
    """读项目时间线的帧率（rateNum, rateDen）；读不到给 None。"""
    try:
        view = rpc.call("project.get", path=proj_path)
        tl = view["project"]["timelines"][0]
        v = tl.get("video") or {}
        if v.get("rateNum") and v.get("rateDen"):
            return int(v["rateNum"]), int(v["rateDen"])
    except (RpcError, KeyError, IndexError, TypeError):
        pass
    return None


def find_workspace(proj_path):
    """从成片项目路径往上找工作区（含 剪口播/ 的那层）；找不到给 None。"""
    cur = os.path.abspath(proj_path)
    for _ in range(5):
        cur = os.path.dirname(cur)
        if not cur or cur == "/":
            break
        if os.path.isdir(os.path.join(cur, "剪口播")):
            return cur
    return None


def record_engine_version(ver, proj_path):
    """把引擎版本写进工作区状态 + 一份独立记录（出问题时能知道是哪版引擎出的片）。

    版本"报出来"不够——必须落盘，否则半年后看到一条片子，查不出它是谁渲的。
    """
    ws = find_workspace(proj_path)
    if not ws:
        return
    payload = {
        "concat": ver.get("concat"),
        "apiVersion": ver.get("apiVersion"),
        "capabilities": ver.get("capabilities"),
        "at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    out_dir = os.path.join(ws, "剪口播", "3_审核")
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "渲染引擎版本.json"), "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    state_js = os.path.join(os.path.dirname(HERE), "state.js")
    if os.path.exists(state_js):
        subprocess.run(["node", state_js, ws, "set",
                        f"engine.concat={payload['concat']}",
                        f"engine.apiVersion={payload['apiVersion']}"],
                       capture_output=True, text=True)
    log(f"引擎版本已记录: {payload['concat']}（api {payload['apiVersion']}）")


def extract_cover(rpc, cover_proj, out_jpg, w, h):
    rpc.call("project.open", path=cover_proj)
    png = out_jpg + ".tmp.png"
    rpc.call("preview.frame", path=cover_proj, time=0.5, output=png,
             width=w, height=h)
    rpc.call("project.close", path=cover_proj, save=False)
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", png,
                    "-q:v", "2", out_jpg], check=True)
    os.remove(png)
    log(f"✅ 封面: {out_jpg}（{w}x{h}，含 GUI 手改）")


def _resolve_notch(args):
    """窄带抑制参数：命令行/env 优先，其次看成片项目目录里的 notch.txt。

    为什么要有 notch.txt：重出这一版是点审核页按钮触发的，走 run_cut.sh，
    那里没法临时加命令行参数；把频点清单落在项目目录里，重出就能自动带上。
    """
    if getattr(args, "notch", ""):
        return args.notch
    try:
        proj = os.path.abspath(args.project)
        cand = os.path.join(proj, "notch.txt")
        if not os.path.exists(cand):
            cand = os.path.join(os.path.dirname(proj), "notch.txt")
        if os.path.exists(cand):
            txt = open(cand, encoding="utf-8").read().strip()
            if txt:
                log(f"读到窄带抑制清单 {cand}: {txt}")
                return txt
    except Exception:  # noqa: BLE001
        pass
    return ""


def main():
    ap = argparse.ArgumentParser(description="成片+封面 → 同一个交付文件夹")
    ap.add_argument("--project", required=True, help="成片项目路径（含 concat.json）")
    ap.add_argument("--out", required=True, help="交付文件夹（自动创建）")
    ap.add_argument("--cover-project", help="封面编辑项目路径（默认取成片同级"
                                            " 3_审核/cover_project.json 指向的项目）")
    ap.add_argument("--cover", help="直接用现成封面 jpg（跳过封面项目抽帧）")
    ap.add_argument("--1080p", dest="p1080", action="store_true",
                    help="成片按源分辨率 1080x1920 导出（默认 4K 2160x3840）")
    ap.add_argument("--codec", default="hevc", choices=["hevc", "h264"])
    ap.add_argument("--crf", type=int, default=18)
    ap.add_argument("--name", help="交付文件名前缀（默认=成片项目目录名）")
    ap.add_argument("--cli", default=DEFAULT_CLI)
    ap.add_argument("--ten-bit", dest="ten_bit", action="store_true", default=True,
                    help="HEVC 10bit（默认开：肤色/暗部更干净）")
    ap.add_argument("--no-ten-bit", dest="ten_bit", action="store_false")
    ap.add_argument("--audio-lufs", type=float, default=-15.0,
                    help="整片目标响度 LUFS（默认 -15，短视频平台甜区 -16~-14）")
    ap.add_argument("--notch", default=os.environ.get("KOUBO_NOTCH", ""),
                    help='窄带抑制（鸣笛/警报），格式 "2710:6.85-7.95;3158:6.85-7.95"；'
                         '也可用环境变量 KOUBO_NOTCH，或写进 <成片项目>/notch.txt')
    ap.add_argument("--no-audio-post", action="store_true",
                    help="跳过音频整片后处理（调试用；正常交付别开）")
    args = ap.parse_args()

    proj_path = os.path.abspath(args.project)
    if not os.path.exists(os.path.join(proj_path, "concat.json")):
        raise SystemExit(f"不是 Concat 项目: {proj_path}")
    name = args.name or os.path.basename(proj_path.rstrip("/"))
    os.makedirs(args.out, exist_ok=True)

    # 封面来源：--cover jpg > --cover-project > 成片同级 3_审核/cover_project.json
    cover_proj = args.cover_project
    if not cover_proj and not args.cover:
        for root, dirs, files in os.walk(os.path.dirname(proj_path)):
            if "cover_project.json" in files:
                marker = json.load(open(os.path.join(root, "cover_project.json")))
                cover_proj = marker.get("path")
                break
            if root.count(os.sep) - proj_path.count(os.sep) > 4:
                dirs[:] = []
    if args.cover and not os.path.exists(args.cover):
        raise SystemExit(f"封面不存在: {args.cover}")

    rpc = make_rpc("oneshot", cli=args.cli)
    t0 = time.time()
    try:
        ver = rpc.call("version")
        log(f"Concat API {ver.get('apiVersion')} / {ver.get('concat')}")
        # 版本门禁：契约版本变了 = 方法形状/字段语义变了，本脚本可能读错字段。
        # 不硬跑，先人工确认。（apiVersion 0.2 从 0.2.2 起没变过）
        api_v = str(ver.get("apiVersion") or "")
        if api_v != REQUIRED_API_VERSION:
            raise SystemExit(
                f"❌ Concat API 契约版本 {api_v} ≠ 本管线要求的 {REQUIRED_API_VERSION}"
                f"（引擎 {ver.get('concat')}）——停止导出，先确认 API 变化，"
                "不要靠试。确认后可改本脚本的 REQUIRED_API_VERSION。")
        record_engine_version(ver, proj_path)
        # 分辨率：竖屏 4K = 源短边 ×2；这里项目是 1080x1920 → 2160x3840
        if args.p1080:
            w, h = 1080, 1920
        else:
            w, h = 2160, 3840
        out_mp4 = os.path.join(args.out, f"{name}_{'1080p' if args.p1080 else '4K'}.mp4")
        export_film(rpc, proj_path, out_mp4, w, h, args.codec, args.crf,
                    ten_bit=args.ten_bit)

        # 音频整片后处理：EQ 塑形 + 响度归一化 + 真峰控制（视频流 copy）。
        # 放在这里 = 出片唯一入口统一做，手机复检听到的就是最终效果。
        if not args.no_audio_post:
            try:
                # 2026-11-10：这里的成品已经混过 BGM，只能做「整片响度归一 + 真峰」。
                # 降噪/人声塑形已前移到 build_concat_timeline 的源音轨上
                # （denoise_track）——因为 DeepFilterNet/RNNoise 见到音乐会当噪声抹掉，
                # 整片降噪会把 BGM 直接消干净（实测 −33dB → −61dB）。
                # 同理 EQ/齿音/压缩也不能再在成片上做，否则会连 BGM 一起改。
                info = postprocess_audio(out_mp4, target_lufs=args.audio_lufs,
                                         denoise="none", use_eq=False, beautify=False,
                                         notch=_resolve_notch(args))
                a = info.get("after") or {}
                log(f"✅ 音频已整片处理：I={a.get('input_i')} LUFS "
                    f"TP={a.get('input_tp')} dBTP（目标 {args.audio_lufs}）")
            except Exception as e:  # noqa: BLE001
                # 音频处理失败不毁片：保留原片，但必须喊出来（QC 会查响度）
                log(f"⚠️ 音频整片后处理失败（保留原片，响度未归一化）：{e}")

        out_cover = os.path.join(args.out, "封面.jpg")
        if args.cover:
            subprocess.run(["cp", args.cover, out_cover], check=True)
            log(f"✅ 封面: {out_cover}（现成 jpg）")
        elif cover_proj:
            extract_cover(rpc, os.path.abspath(cover_proj), out_cover, w, h)
        else:
            log("⚠️ 未找到封面来源（--cover / --cover-project / cover_project.json），"
                "交付包只有成片")
    finally:
        rpc.close()

    log(f"交付包就绪: {args.out}（总耗时 {time.time() - t0:.0f}s）")
    for f in sorted(os.listdir(args.out)):
        p = os.path.join(args.out, f)
        log(f"  {f}  {os.path.getsize(p) / 1e6:.0f} MB")


if __name__ == "__main__":
    main()
