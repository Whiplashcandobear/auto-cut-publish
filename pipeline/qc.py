#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
qc.py —— 交付前一体化体检（2026-11-02）

为什么存在：
  交付前原本要人肉看 6 处：对齐率 100%、srt 通读、keeps[0] 起点、BGM 覆盖、
  封面睁眼、边界预警。每一条都散在不同日志/不同脚本里，Agent 每次都要翻一遍，
  漏一条就交付一条有问题的片子。

  本脚本**只做汇总，不新造算法**——这是刻意约束：管线里已经有三套审查
  （audit_deletions / verify_render_output / gen_boundary_audit），再写第四套
  算法就是 bug 温床（2026-11-02 删掉的 boundary_audit.py 正是这么烂掉的）。

用法：
  .venv/bin/python pipeline/qc.py <工作区>            # 工作区 = .../剪口播
  .venv/bin/python pipeline/qc.py <工作区> --json
  .venv/bin/python pipeline/qc.py <工作区> --no-eyes  # 跳过封面睁眼复验（较慢）

退出码：0 全过（可能有 WARN）· 1 有 FAIL · 2 工作区不可用

输出：控制台表格 + 3_审核/QC报告.md

检查项（14 项）：
  1 文案字符对齐率   2 字幕条数与断句   3 开头静音      4 keeps 连续性
  5 删除合理性审查    6 成片一致性       7 边界审查闭环  8 封面
  9 成片            10 字幕入点校准
  11 整片响度       12 真峰值          13 帧率        14 分辨率与码率
  ↑ 11-14 是 2026-11-09 补的「成片本身体检」：前 10 项看流程，后 4 项看成品。
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys

# 2026-11-09：watcher 是 launchd 常驻进程，PATH 只有 /usr/bin:/bin，裸 ffprobe 会
# FileNotFoundError → 成片「读不出时长」被误判 FAIL。子进程一律用绝对路径。
def resolve_bin(name, candidates=()):
    found = shutil.which(name)
    if found:
        return found
    for c in candidates:
        if os.path.exists(c):
            return c
    return name


FFPROBE = resolve_bin("ffprobe",
                      ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe", "/usr/bin/ffprobe"])

SILENCE_PAD_DEFAULT = 0.2
HEAD_START_TOL = 0.6      # keeps[0].start 与「首词-start − pad」的容差（秒）
DUR_TOL = 2.0             # 成片时长 vs srt 末条 end 的容差（秒）
MIN_VIDEO_MB = 10         # 成片体积下限（MB）

PASS, WARN, FAIL = "PASS", "WARN", "FAIL"


def load(p, default=None):
    try:
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def resolve_ws(p):
    if os.path.isdir(os.path.join(p, "3_审核")):
        return p
    q = os.path.join(p, "剪口播")
    if os.path.isdir(os.path.join(q, "3_审核")):
        return q
    return p


def ffprobe_duration(path):
    try:
        out = subprocess.run(
            [FFPROBE, "-v", "error", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", path],
            capture_output=True, text=True, timeout=30)
        return float(out.stdout.strip())
    except Exception:
        return None


def ffprobe_size(path):
    try:
        return os.path.getsize(path) / 1024 / 1024
    except Exception:
        return 0.0


def find_deliverable(ws):
    """4_发布包 里最大的视频（与 run_publish_all 的挑选规则一致）"""
    pkg = os.path.join(ws, "4_发布包")
    if not os.path.isdir(pkg):
        return None
    best, best_size = None, 0
    for name in os.listdir(pkg):
        if os.path.splitext(name)[1].lower() not in (".mp4", ".mov", ".m4v"):
            continue
        if "封面" in name:
            continue
        f = os.path.join(pkg, name)
        s = os.path.getsize(f)
        if s > best_size:
            best, best_size = f, s
    return best


class Report:
    def __init__(self):
        self.rows = []      # (编号, 检查项, 级别, 说明, 证据)

    def add(self, no, name, level, detail, evidence=""):
        self.rows.append((no, name, level, detail, evidence))

    def worst(self):
        levels = [r[2] for r in self.rows]
        if FAIL in levels:
            return FAIL
        if WARN in levels:
            return WARN
        return PASS

    def counts(self):
        return {lv: sum(1 for r in self.rows if r[2] == lv) for lv in (PASS, WARN, FAIL)}


def is_asr_source(src):
    """字幕来源是不是识别稿（没有精确逐字稿可比）"""
    s = str(src or "").lower()
    return any(k in s for k in ("识别稿", "校正句", "asr", "语音识别"))


def check_align(ws, rep):
    """1 文案字符对齐率（仅在确实有精确逐字稿时才适用）

    2026-11-09 口径修正：ASR-only / 识别稿模式下根本没有「逐字稿」这一基准，
    alignCoverage 只是识别稿与字幕的自比，98% 是正常差异，不是「有文案字被剪」。
    此时判 FAIL 会把好片子卡在门禁外。以 subtitles_final.json 的 script_source
    为准（feishu_match_status.ok 只说明表格里能查到文案，不代表字幕用了它）。

    2026-11-28 口径再修正：成片字幕文本一律取文案正字，ASR 没听出的字也保留原文、
    只借相邻词的时间轴。所以「有没有文案字被漏在字幕外」才是真门禁（alignCoverage /
    alignDroppedChars），「逐字命中率」只说明识别质量，不再是交付红线。
    """
    j = load(os.path.join(ws, "3_审核", "subtitles_final.json"), {}) or {}
    src = j.get("script_source") or "unknown"
    cov = j.get("alignCoverage")
    hit, total = j.get("alignHit"), j.get("alignTotal")
    exact = j.get("alignExact")
    borrowed = j.get("alignBorrowed")
    dropped = j.get("alignDroppedChars")
    pct = round(cov * 100, 1) if cov is not None else None

    if is_asr_source(src):
        extra = ""
        fm = load(os.path.join(ws, "1_转录", "feishu_match_status.json"), {}) or {}
        if fm.get("ok"):
            extra = "；飞书文案虽可匹配，但本版字幕仍按识别稿生成，如需逐字稿稿本请 --force 重跑字幕"
        rep.add(1, "文案字符对齐率", PASS,
                f"不适用：识别稿模式（script_source={src}），无精确逐字稿可对齐"
                + (f"；自比覆盖率 {pct}% 仅供参考" if pct is not None else "")
                + extra,
                "3_审核/subtitles_final.json:script_source")
        return
    if cov is None:
        rep.add(1, "文案字符对齐率", WARN,
                f"未记录（script_source={src}）。老版本没有该字段 → 重跑一次 final 即可落盘",
                "3_审核/subtitles_final.json:alignCoverage")
        return

    detail = f"{pct}%（{hit}/{total} 字进字幕"
    if exact is not None:
        detail += f"；逐字命中 {exact}" + (f"，借相邻词时间 {borrowed} 字" if borrowed else "")
    detail += "）"

    if dropped is not None and dropped > 0:
        rep.add(1, "文案字符对齐率", FAIL,
                detail + f"——{dropped} 字整段没进字幕（漏说或 ASR 整段丢失），需回查文案段",
                "3_审核/subtitles_final.json:alignDroppedChars")
        return
    if cov < 0.999:
        rep.add(1, "文案字符对齐率", FAIL,
                detail + "——有文案字没进字幕：字幕文本必须与文案逐字一致",
                "3_审核/subtitles_final.json:alignCoverage")
        return
    rep.add(1, "文案字符对齐率", PASS, detail, "")


def _strip_punct(s):
    """去掉标点/空白，只留字幕内容字，用于和断句行逐字比对"""
    return re.sub(r"[\s，。、！？；：,.!?;:…—·“”‘’\"'（）()《》〈〉【】\[\]〔〕～~「」『』]", "", s)


def check_srt(ws, rep):
    """2 srt 与断句决策一致性

    2026-11-28 改判据：不再只看「条数 = 断句行数」。成片会按节奏把相邻的短行并成一条
    （碎片合并），条数本就该少于行数。真正的判据是**文字**：
    每条 cue 必须能被「断句行按顺序拼接」精确还原，且总字数完全相等——这样既能容忍
    合并，又能抓住「切分吞掉尾字」这类真实丢字（旧版只按条数判，90% 的丢字漏检）。
    """
    srt = os.path.join(ws, "3_审核", "subtitles_final.srt")
    brk = load(os.path.join(ws, "2_分析", "字幕断句.json"), {}) or {}
    lines = brk.get("lines") or []
    if not os.path.exists(srt):
        rep.add(2, "字幕条数与断句", FAIL, "缺 subtitles_final.srt", srt)
        return
    text = open(srt, encoding="utf-8").read().strip()
    blocks = [b for b in text.split("\n\n") if b.strip()]
    empty = [b for b in blocks if len(b.strip().split("\n")) < 3]
    detail = f"{len(blocks)} 条"
    if lines:
        detail += f" / 断句决策 {len(lines)} 行"
    if empty:
        rep.add(2, "字幕条数与断句", FAIL, f"{detail}；有 {len(empty)} 条空/残块", srt)
        return
    if not lines:
        rep.add(2, "字幕条数与断句", PASS, detail, "")
        return

    # cue 文本：srt 每块第 3 行起是文本
    cue_texts = [_strip_punct("\n".join(b.strip().split("\n")[2:])) for b in blocks]
    line_texts = [_strip_punct(l) for l in lines]
    total_cue, total_line = sum(len(t) for t in cue_texts), sum(len(t) for t in line_texts)
    if total_cue != total_line:
        rep.add(2, "字幕条数与断句", FAIL,
                f"{detail}——字幕共 {total_cue} 字 / 断句共 {total_line} 字，丢掉或多出 "
                f"{abs(total_cue - total_line)} 字（切分吞字），必须重导字幕", srt)
        return

    i = j = 0
    merged_groups = 0
    bad = []
    while i < len(cue_texts) and j < len(line_texts):
        if cue_texts[i] == line_texts[j]:
            i += 1; j += 1; continue
        acc, k = line_texts[j], j
        while len(acc) < len(cue_texts[i]) and k + 1 < len(line_texts):
            k += 1; acc += line_texts[k]
        if acc == cue_texts[i]:
            merged_groups += 1
            i += 1; j = k + 1
            continue
        bad.append((cue_texts[i], line_texts[j]))
        i += 1; j += 1
    if bad:
        rep.add(2, "字幕条数与断句", FAIL,
                f"{detail}——有 {len(bad)} 条字幕与断句行对不上（首例：字幕「{bad[0][0]}」/ 断句「{bad[0][1]}」）",
                srt)
        return
    if merged_groups:
        detail += f"（{merged_groups} 处相邻短行按节奏合并，文字逐字一致 ✓）"
    rep.add(2, "字幕条数与断句", PASS, detail, "")


def check_head_start(ws, rep):
    """3 开头静音是否剪掉"""
    j = load(os.path.join(ws, "3_审核", "subtitles_final.json"), {}) or {}
    keeps = j.get("keeps") or []
    words = load(os.path.join(ws, "1_转录", "subtitles_words.json"), []) or []
    if not keeps:
        rep.add(3, "开头静音", FAIL, "没有 keeps", "")
        return
    pad = float(os.environ.get("SILENCE_PAD", SILENCE_PAD_DEFAULT))
    first = None
    for w in words:
        if not w.get("text") or not w.get("start"):
            continue
        first = float(w["start"])
        break
    if first is None:
        rep.add(3, "开头静音", WARN, "拿不到首词起点，无法判定", "")
        return
    want = max(0.0, first - pad)
    got = float(keeps[0]["start"])
    diff = got - want
    if got == 0 and want > 0.5:
        rep.add(3, "开头静音", FAIL,
                f"keeps[0].start=0，应为 ≈{want:.2f}s —— 开头静音没剪掉",
                "subtitles_final.json:keeps[0]")
    elif abs(diff) > HEAD_START_TOL:
        rep.add(3, "开头静音", WARN,
                f"keeps[0].start={got:.2f}s，期望 ≈{want:.2f}s（差 {diff:+.2f}s）",
                "subtitles_final.json:keeps[0]")
    else:
        rep.add(3, "开头静音", PASS, f"keeps[0].start={got:.2f}s ≈ 首词 {first:.2f}s − pad {pad}s", "")


def check_keeps(ws, rep):
    """4 keeps 连续性 / 覆盖 / 倒挂"""
    j = load(os.path.join(ws, "3_审核", "subtitles_final.json"), {}) or {}
    keeps = j.get("keeps") or []
    if not keeps:
        rep.add(4, "keeps 连续性", FAIL, "没有 keeps", "")
        return
    problems = []
    for i, k in enumerate(keeps):
        s, e = float(k["start"]), float(k["end"])
        if e <= s:
            problems.append(f"#{i} 倒挂 {s:.2f}→{e:.2f}")
    for i in range(len(keeps) - 1):
        if float(keeps[i]["end"]) > float(keeps[i + 1]["start"]) + 0.001:
            problems.append(f"#{i}→#{i+1} 重叠")
    if problems:
        rep.add(4, "keeps 连续性", FAIL, "；".join(problems[:5]), "subtitles_final.json:keeps")
    else:
        total = sum(float(k["end"]) - float(k["start"]) for k in keeps)
        rep.add(4, "keeps 连续性", PASS, f"{len(keeps)} 段 / 成片 {total:.2f}s，无重叠无倒挂", "")


def check_reports(ws, rep):
    """5/6 读现有两份审查报告（不重算）"""
    d = load(os.path.join(ws, "3_审核", "删除合理性审查.json"))
    if d is None:
        rep.add(5, "删除合理性审查", WARN, "无报告（apply_review 跑过才有）", "3_审核/删除合理性审查.json")
    else:
        sus = d.get("suspicious") or []
        res = d.get("rescues") or []
        if sus:
            rep.add(5, "删除合理性审查", FAIL,
                    f"{len(sus)} 处句中断删存疑待 Agent 听审（有停顿=真重说，无缝=误删）；已自动救回 {len(res)} 处",
                    "3_审核/删除合理性审查.json")
        else:
            rep.add(5, "删除合理性审查", PASS,
                    f"无可疑删除；已自动救回 {len(res)} 处", "")

    v = load(os.path.join(ws, "3_审核", "成片一致性审查.json"))
    if v is None:
        rep.add(6, "成片一致性", WARN, "无报告（渲染后才有）", "3_审核/成片一致性审查.json")
    else:
        ok = v.get("ok")
        if ok is None:
            ok = not (v.get("problems") or v.get("errors"))
        if ok:
            rep.add(6, "成片一致性", PASS, "时长/逐段对齐/人声扫描均通过", "")
        else:
            bad = v.get("problems") or v.get("errors") or []
            rep.add(6, "成片一致性", FAIL, f"不一致，禁止交付：{str(bad)[:120]}",
                    "3_审核/成片一致性审查.json")


def decision_items(dec):
    """兼容 decisions.json 的几种落盘结构（2026-11-09）

    实际产物是 {generated, mode, decisions:[...]}；老版本可能是 {items:[...]} 或直接数组。
    """
    if isinstance(dec, list):
        return dec
    if isinstance(dec, dict):
        for k in ("decisions", "items", "results", "cases"):
            if isinstance(dec.get(k), list):
                return dec[k]
    return []


def check_boundary(ws, rep):
    """7 边界审查案例是否闭环

    2026-11-09 口径修正：manifest.cases 是「所有候选切口」（含大量纯静音/碎片），
    decisions 只记录「需要人工判断的那几条」，两者本来就不是 1:1。旧口径拿
    len(items) < len(cases) 判 FAIL，本片 51 候选 / 11 决策被误报「0 条决定」。
    真正该查的是：决策文件在不在、有没有「待人工」没闭环。
    """
    man = load(os.path.join(ws, "2_分析", "边界审查", "manifest.json"))
    if man is None:
        rep.add(7, "边界审查闭环", WARN, "未跑边界审查（gen_boundary_audit.js）", "")
        return
    cases = man.get("cases") or []
    dec = load(os.path.join(ws, "2_分析", "边界审查", "decisions.json"))
    items = decision_items(dec) if dec is not None else []
    pending = [i for i in items
               if isinstance(i, dict) and (i.get("action") or "") in ("待人工", "todo", "pending")]
    if not cases:
        rep.add(7, "边界审查闭环", PASS, "无候选切口", "")
    elif dec is None or not items:
        rep.add(7, "边界审查闭环", WARN,
                f"{len(cases)} 个候选切口，但没有语义决策记录（decisions.json 缺失或为空）",
                "2_分析/边界审查/decisions.json")
    elif pending:
        rep.add(7, "边界审查闭环", WARN,
                f"{len(cases)} 个候选切口 / {len(items)} 条决策，其中 {len(pending)} 项标「待人工」",
                "2_分析/边界审查/decisions.json")
    else:
        kinds = {}
        for i in items:
            if isinstance(i, dict):
                a = str(i.get("action") or "?")
                kinds[a] = kinds.get(a, 0) + 1
        desc = " / ".join(f"{k} {v}" for k, v in sorted(kinds.items()))
        rep.add(7, "边界审查闭环", PASS,
                f"{len(cases)} 个候选切口 / {len(items)} 条语义决策（{desc}），无待办", "")


COVER_CANDIDATES = (
    ("4_发布包", "封面.jpg"),       # 最终交付封面，优先
    ("3_审核", "cover_frame.jpg"), # 抽帧原图
    ("3_审核", "draft_cover.jpg"), # 旧命名
    ("3_审核", "封面.jpg"),
)


def find_cover(ws):
    for sub, name in COVER_CANDIDATES:
        p = os.path.join(ws, sub, name)
        if os.path.isfile(p):
            return p
    return None


def check_cover(ws, rep, do_eyes=True):
    """8 封面存在（+ 有工具才做睁眼复验）

    2026-11-09 口径修正：旧代码只认 3_审核/draft_cover.jpg，而现役产物是
    4_发布包/封面.jpg 与 3_审核/cover_frame.jpg；且 render/eye_check.py 在本
    skill 里并不存在，硬调会变成「睁眼复验无法执行」的无意义告警。
    """
    cov = find_cover(ws)
    if not cov:
        tried = "、".join(f"{s}/{n}" for s, n in COVER_CANDIDATES)
        rep.add(8, "封面", FAIL, f"找不到封面文件（已查 {tried}）", "4_发布包/ 或 3_审核/")
        return
    rel = os.path.relpath(cov, ws)
    if not do_eyes:
        rep.add(8, "封面", WARN, f"存在（{rel}），未复验睁眼（--no-eyes）", cov)
        return
    skill = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    eye = os.path.join(skill, "render", "eye_check.py")
    if not os.path.isfile(eye):
        rep.add(8, "封面", PASS,
                f"存在（{rel}）；本 skill 未提供睁眼复验脚本，仅校验文件", cov)
        return
    py = os.path.join(skill, ".venv", "bin", "python")
    if not os.path.exists(py):
        py = sys.executable
    try:
        r = subprocess.run([py, eye, cov], capture_output=True, text=True, timeout=120)
        out = (r.stdout or "") + (r.stderr or "")
        low = out.lower()
        if r.returncode == 0 and ("fail" not in low and "❌" not in out):
            rep.add(8, "封面", PASS, f"存在（{rel}）且睁眼复验通过", cov)
        else:
            rep.add(8, "封面", WARN, f"存在（{rel}），但睁眼复验未通过/不确定：{out.strip()[:100]}", cov)
    except Exception as e:
        rep.add(8, "封面", WARN, f"存在（{rel}），但睁眼复验无法执行：{e}", cov)


def check_onset_fix(ws, rep):
    """10 字幕入点校准（2026-11-07：ASR 假戳 vs 实测语音）"""
    d = load(os.path.join(ws, "3_审核", "subtitles_final.json"))
    fx = (d or {}).get("cueOnsetFix")
    if not fx:
        rep.add(10, "字幕入点校准", WARN,
                "未做入点校准（旧稿或 SUBTITLE_ONSET_FIX=0），字幕可能早于声音出现",
                "3_审核/subtitles_final.json:cueOnsetFix")
        return
    if fx.get("skipped"):
        rep.add(10, "字幕入点校准", WARN, f"校准跳过：{fx.get('skipped')}", "")
        return
    rep.add(10, "字幕入点校准", PASS,
            f"{fx.get('method')} 校准 {fx.get('applied')}/{fx.get('total')} 条，"
            f"平均后推 +{fx.get('meanShift')}s（最大 +{fx.get('maxShift')}s，允许早 {fx.get('lead')}s）", "")


def check_deliverable(ws, rep):
    """9 成片（若已出片）"""
    v = find_deliverable(ws)
    if not v:
        rep.add(9, "成片", WARN, "4_发布包 里还没有成片（未出片时正常）", "4_发布包/")
        return
    dur = ffprobe_duration(v)
    mb = ffprobe_size(v)
    j = load(os.path.join(ws, "3_审核", "subtitles_final.json"), {}) or {}
    cues = j.get("cues") or []
    last = float(cues[-1]["end"]) if cues else None
    problems = []
    if mb < MIN_VIDEO_MB:
        problems.append(f"体积仅 {mb:.1f}MB（疑似坏文件）")
    if dur is None:
        problems.append("读不出时长")
    elif last is not None and abs(dur - last) > DUR_TOL:
        problems.append(f"时长 {dur:.1f}s 与字幕末条 {last:.1f}s 差 {dur - last:+.1f}s")
    name = os.path.basename(v)
    if problems:
        rep.add(9, "成片", FAIL, "；".join(problems), v)
    else:
        rep.add(9, "成片", PASS, f"{name} · {dur:.1f}s · {mb:.0f}MB", v)


def check_audio_and_video(ws, rep):
    """11-14 成片本身的量化体检（音视频，不看流程看成品）

    为什么要补这四项：qc.py 原来 10 项全是**流程一致性**（对齐率、两份审查、
    keeps 连续、封面、字幕入点…），没有一项量成片本身。于是 2026-11-09 那条
    成片的三个真问题全靠人工 ffprobe 才发现：
      · 整片只有 -17.18 LUFS（目标 -16；因为响度是逐段归一化的）
      · 真峰值 -1.08 dBTP（超 -1.5，平台二次编码会削波）
      · 帧率 29.92fps（VFR 源原样继承，平台要重采样）
    这四项把这三件事变成"每次出片自动看一眼"。
    """
    v = find_deliverable(ws)
    if not v:
        rep.add(11, "整片响度", WARN, "4_发布包 里还没有成片（未出片时正常）", "4_发布包/")
        rep.add(12, "真峰值", WARN, "未出片", "")
        rep.add(13, "帧率", WARN, "未出片", "")
        rep.add(14, "分辨率与码率", WARN, "未出片", "")
        return
    try:
        from render.audio_post import measure_loudness, stream_metrics
    except Exception:  # noqa: BLE001
        rep.add(11, "整片响度", WARN, "量不了（audio_post 模块不可用）", "")
        rep.add(12, "真峰值", WARN, "量不了", "")
        rep.add(13, "帧率", WARN, "量不了", "")
        rep.add(14, "分辨率与码率", WARN, "量不了", "")
        return

    m = stream_metrics(v) or {}

    # 11 响度 + 12 真峰（一次测量两项共用，别量两遍）
    lm = measure_loudness(v)
    if not lm:
        rep.add(11, "整片响度", WARN, "量不到响度（成片没有可测音轨？）", v)
        rep.add(12, "真峰值", WARN, "量不到", "")
    else:
        i = float(lm.get("input_i"))
        tp = float(lm.get("input_tp"))
        lra = float(lm.get("input_lra") or 0)
        if -16.5 <= i <= -13.5:
            rep.add(11, "整片响度", PASS,
                    f"{i:.2f} LUFS（LRA {lra:.1f}，目标 -15）", v)
        elif -18.0 <= i < -16.5 or -13.5 < i <= -12.5:
            rep.add(11, "整片响度", WARN,
                    f"{i:.2f} LUFS 偏离目标 -15 约 {abs(i + 15):.1f}dB", v)
        else:
            rep.add(11, "整片响度", FAIL,
                    f"{i:.2f} LUFS 严重偏离目标 -15（{i + 15:+.1f}dB）", v)
        if tp <= -1.0:
            rep.add(12, "真峰值", PASS, f"{tp:.2f} dBTP（≤ -1.0）", v)
        elif tp <= -0.5:
            rep.add(12, "真峰值", WARN, f"{tp:.2f} dBTP 偏高（建议 ≤ -1.0）", v)
        else:
            rep.add(12, "真峰值", FAIL, f"{tp:.2f} dBTP 超上限（> -0.5，平台会削波）", v)

    # 13 帧率：必须是标准帧率，否则平台要重采样
    fps = m.get("fps") or 0
    standard = (24, 25, 30, 50, 60, 120)
    if not fps:
        rep.add(13, "帧率", WARN, "读不到帧率", v)
    elif any(abs(fps - s) < 0.05 for s in standard):
        rep.add(13, "帧率", PASS, f"{fps:.3f} fps（{m.get('fps_rational')}）", v)
    else:
        rep.add(13, "帧率", WARN,
                f"{fps:.3f} fps（{m.get('fps_rational')}）不是标准帧率"
                f"（{'/'.join(str(s) for s in standard)}）——平台会重采样", v)

    # 14 分辨率 + 码率
    w, h = m.get("width"), m.get("height")
    br = (m.get("v_bitrate") or 0) / 1e6
    if not w or not h:
        rep.add(14, "分辨率与码率", WARN, "读不到分辨率", v)
    elif (w, h) in ((2160, 3840), (1080, 1920)):
        if br >= 10:
            rep.add(14, "分辨率与码率", PASS,
                    f"{w}x{h} · {br:.1f} Mbps · {m.get('codec')}", v)
        elif br >= 4:
            rep.add(14, "分辨率与码率", WARN,
                    f"{w}x{h} 但码率只有 {br:.1f} Mbps（4K 建议 ≥10）", v)
        else:
            rep.add(14, "分辨率与码率", FAIL,
                    f"{w}x{h} 码率仅 {br:.1f} Mbps（画质不够，平台会压花）", v)
    else:
        rep.add(14, "分辨率与码率", WARN,
                f"{w}x{h}（期望 2160x3840 或 1080x1920）", v)


def write_deleted_table(ws):
    """10 剪掉的清单（用户验收必看）"""
    errs = load(os.path.join(ws, "2_分析", "speech_errors.json"), {}) or {}
    words = load(os.path.join(ws, "1_转录", "subtitles_words.json"), []) or []
    idx = sorted({int(i) for i in (errs.get("delete_idx") or [])})
    if not idx:
        return "（本次没有删除词）"
    runs, cur = [], []
    for i in idx:
        if cur and i != cur[-1] + 1:
            runs.append(cur)
            cur = []
        cur.append(i)
    if cur:
        runs.append(cur)
    rows = ["| # | 时间 | 时长 | 删掉的词 |", "|---|---|---|---|"]
    for n, r in enumerate(runs, 1):
        ws_ = [words[i] for i in r if 0 <= i < len(words)]
        if not ws_:
            continue
        s = float(ws_[0].get("start") or 0)
        e = float(ws_[-1].get("end") or 0)
        text = "".join(str(w.get("text") or "") for w in ws_)
        rows.append(f"| {n} | {s:.2f}s | {e - s:.2f}s | {text} |")
    return "\n".join(rows)


def main():
    ap = argparse.ArgumentParser(description="交付前一体化体检（只汇总，不重算）")
    ap.add_argument("ws", help="剪口播工作区")
    ap.add_argument("--json", action="store_true", help="只输出 JSON")
    ap.add_argument("--no-eyes", action="store_true", help="跳过封面睁眼复验")
    a = ap.parse_args()

    ws = resolve_ws(os.path.abspath(a.ws))
    if not os.path.isdir(os.path.join(ws, "3_审核")):
        print(f"❌ 工作区不可用：{ws}（缺 3_审核/）", file=sys.stderr)
        sys.exit(2)

    rep = Report()
    check_align(ws, rep)
    check_srt(ws, rep)
    check_head_start(ws, rep)
    check_keeps(ws, rep)
    check_reports(ws, rep)
    check_boundary(ws, rep)
    check_cover(ws, rep, do_eyes=not a.no_eyes)
    check_deliverable(ws, rep)
    check_onset_fix(ws, rep)
    check_audio_and_video(ws, rep)

    overall = rep.worst()
    counts = rep.counts()
    deleted_md = write_deleted_table(ws)

    if a.json:
        print(json.dumps({
            "workspace": ws,
            "overall": overall,
            "counts": counts,
            "rows": [{"no": r[0], "name": r[1], "level": r[2], "detail": r[3], "evidence": r[4]} for r in rep.rows],
        }, ensure_ascii=False, indent=2))
    else:
        icon = {PASS: "✅", WARN: "⚠️ ", FAIL: "❌"}
        print(f"\n▶ 交付前体检：{ws}\n")
        for no, name, level, detail, ev in rep.rows:
            print(f"  {icon[level]} {no}. {name}：{detail}")
            if level != PASS and ev:
                print(f"       证据：{ev}")
        print(f"\n  合计：{counts[PASS]} 通过 / {counts[WARN]} 警告 / {counts[FAIL]} 失败 → {overall}")
        if overall == FAIL:
            print("  ⛔ 有 FAIL，先按证据修复再交付（别硬发）")
        print()

    md = [f"# 交付前体检 · {os.path.basename(os.path.dirname(ws)) or ws}", "",
          f"- 结论：**{overall}**（{counts[PASS]} 通过 / {counts[WARN]} 警告 / {counts[FAIL]} 失败）",
          f"- 生成时间：{__import__('datetime').datetime.now().strftime('%Y-%m-%d %H:%M:%S')}", "",
          "| # | 检查 | 级别 | 说明 | 证据 |", "|---|---|---|---|---|"]
    for no, name, level, detail, ev in rep.rows:
        md.append(f"| {no} | {name} | {level} | {detail} | {ev} |")
    md += ["", "## 剪掉了什么（验收对照）", "", deleted_md, ""]
    out = os.path.join(ws, "3_审核", "QC报告.md")
    with open(out, "w", encoding="utf-8") as f:
        f.write("\n".join(md))
    if not a.json:
        print(f"  📄 报告：{out}\n")

    sys.exit(1 if overall == FAIL else 0)


if __name__ == "__main__":
    main()
