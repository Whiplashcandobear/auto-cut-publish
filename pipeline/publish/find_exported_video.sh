#!/usr/bin/env bash
# 剪映模式导出成片定位（2026-10-27 定版）
#
# 用途：剪映模式（RENDER=jianying）下用户在剪映点导出后说「我已导出了/发发布」时，
#      按默认导出路径定位成片，交给发布流程（run_publish_all.sh --video）。
#
# 默认导出路径约定（用户已按此操作）：$HOME/Movies/<标题文件夹>/
#   - 文件夹名 = 自动剪辑流程时 Agent 按规则拟定的标题（= 剪映草稿名 <标题>，即 TITLE_BASE：
#     飞书选题标题清理非法字符/截断 30 字 > 封面.json title > 视频名）
#   - 目录形态：<标题>/（当前主流）；旧批次 <标题>_自动粗剪/ 仍兼容定位
#   - 文件夹内 = <同名>.mov/.mp4（剪映导出成片）+ <同名>-封面.jpg（导出封面）
#
# 用法:
#   bash find_exported_video.sh <剪口播工作区> [--movies <目录>] [--prefix <标题>]
#      <剪口播工作区>  必填：run_cut.sh 产出的 <输出根>/<时间戳>_<视频名>/剪口播
#      --movies        导出根目录，默认 $HOME/Movies（即 macOS「影片」）
#      --prefix        手动指定标题（覆盖工作区推导；用于 Agent 判断与文件系统名不一致时）
#
# 输出（成功）: 第 1 行 = 成片绝对路径；第 2 行起可选 `封面: <路径>`
# 失败: 退出码 1，stderr 列出导出根下最近修改的目录候选，供 Agent 人工核对
set -uo pipefail

WS="${1:-}"
MOVIES="$HOME/Movies"
PREFIX=""

while [ $# -gt 0 ]; do
  case "$1" in
    --movies)  MOVIES="$2"; shift 2 ;;
    --prefix)  PREFIX="$2"; shift 2 ;;
    *) shift ;;
  esac
done

[ -z "$WS" ] && { echo "用法: bash find_exported_video.sh <剪口播工作区> [--movies <目录>] [--prefix <标题>]" >&2; exit 2; }
[ -d "$WS" ] || { echo "❌ 工作区不存在: $WS" >&2; exit 2; }

MOVIES="${MOVIES:-$HOME/Movies}"
[ -d "$MOVIES" ] || { echo "❌ 导出根目录不存在: $MOVIES" >&2; exit 2; }

WS="$WS" MOVIES="$MOVIES" PREFIX="$PREFIX" /usr/bin/python3 - "$@" <<'PYEOF'
import json, os, re, sys

ws = os.environ["WS"]
movies = os.environ["MOVIES"]
prefix = os.environ.get("PREFIX", "") or ""

VIDEO_EXTS = (".mov", ".mp4", ".m4v", ".avi", ".mkv")

def clean_title(t):
    """与 run_cut.sh TITLE_BASE 同款清理：非法字符/换行→空格，strip，截断 30 字"""
    t = re.sub(r"[/\\:*?\"<>|\n\r\t]+", " ", t).strip()[:30]
    return t

def derive_title():
    """标题拟定规则：
    0) state.json 的 draft_name（2026-11-07 新增）——导出文件夹名 = 剪映草稿名；
       当 DRAFT_NAME 注入／自定义草稿名／同名草稿被占用而改名时，
       它与飞书标题不同，优先用它才找得到（否则只能靠 --prefix 手动救）。
    1) 飞书选题标题（feishu_script.json，matched 且非空）
    2) 封面.json 的 title（ASR-only 模式 Agent 拟定的钩子标题）
    3) 工作区上层目录名去掉 <时间戳>_ 前缀（= 视频名）"""
    st = os.path.join(os.path.dirname(ws), "state.json")
    if os.path.isfile(st):
        try:
            d = json.load(open(st, encoding="utf-8"))
            t = (d.get("draft_name") or "").strip()
            if t:
                return clean_title(t)
        except Exception:
            pass
    fs = os.path.join(ws, "1_转录", "feishu_script.json")
    if os.path.isfile(fs):
        try:
            d = json.load(open(fs, encoding="utf-8"))
            t = (d.get("title") or "").strip()
            if d.get("matched") and t:
                return clean_title(t)
        except Exception:
            pass
    cov = os.path.join(ws, "2_分析", "封面.json")
    if os.path.isfile(cov):
        try:
            d = json.load(open(cov, encoding="utf-8"))
            t = (d.get("title") or "").strip()
            if t:
                return clean_title(t)
        except Exception:
            pass
    parent = os.path.basename(os.path.dirname(ws))
    # <时间戳>_<视频名> → 去掉时间戳前缀（视频名常带 _raw）
    m = re.match(r"^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}_(.*)$", parent)
    if m:
        return clean_title(m.group(1))
    return clean_title(parent)

def list_videos(d):
    """目录内最新导出的视频（排除封面图/临时文件）"""
    best, best_m = None, -1
    for f in os.listdir(d):
        p = os.path.join(d, f)
        if not os.path.isfile(p):
            continue
        if not f.lower().endswith(VIDEO_EXTS):
            continue
        if re.search(r"封面", f):
            continue
        m = os.path.getmtime(p)
        if m > best_m:
            best, best_m = p, m
    return best

def find_cover(video_path):
    """同名 -封面.jpg（剪映导出封面命名 <名>-封面.jpg）"""
    if not video_path:
        return None
    base = os.path.splitext(os.path.basename(video_path))[0]
    d = os.path.dirname(video_path)
    cands = [os.path.join(d, base + "-封面.jpg"), os.path.join(d, base + "封面.jpg")]
    for c in cands:
        if os.path.isfile(c):
            return c
    for f in os.listdir(d):
        if f.endswith(".jpg") and "封面" in f:
            return os.path.join(d, f)
    return None

def recent_candidates(limit=10):
    """导出根下最近修改的含视频目录（模糊匹配失败时的兜底候选）"""
    out = []
    for name in os.listdir(movies):
        d = os.path.join(movies, name)
        if not os.path.isdir(d):
            continue
        try:
            m = max((os.path.getmtime(os.path.join(d, f))
                     for f in os.listdir(d)
                     if os.path.isfile(os.path.join(d, f)) and f.lower().endswith(VIDEO_EXTS)),
                    default=-1)
        except OSError:
            m = -1
        if m > 0:
            out.append((m, name, d))
    out.sort(reverse=True)
    return out[:limit]

title = clean_title(prefix) if prefix else derive_title()
if not title:
    print("❌ 无法从工作区推导标题（feishu_script/封面.json 均无 title）", file=sys.stderr)
    sys.exit(2)

# ── 目录匹配：精确 → 前缀模糊 → 兜底候选 ──
def strip_suffix(name):
    """去掉草稿名后缀 _自动粗剪"""
    return re.sub(r"_自动粗剪$", "", name)

exact = [os.path.join(movies, title),
         os.path.join(movies, title + "_自动粗剪")]
found_dir = None
for d in exact:
    if os.path.isdir(d) and list_videos(d):
        found_dir = d
        break

if not found_dir:
    # 模糊：目录名（去 _自动粗剪 后）与标题互为前缀（处理 30 字截断、标题微调）
    fuzzy = []
    for name in os.listdir(movies):
        d = os.path.join(movies, name)
        if not os.path.isdir(d) or not list_videos(d):
            continue
        base = strip_suffix(name)
        if base.startswith(title) or title.startswith(base):
            fuzzy.append((os.path.getmtime(d), d, name))
    if fuzzy:
        fuzzy.sort(reverse=True)
        found_dir = fuzzy[0][1]

if not found_dir:
    print(f"❌ {movies}/ 下未找到标题「{title}」的导出文件夹（<{title}>_自动粗剪 或 <{title}>）", file=sys.stderr)
    print("   最近修改的候选目录（可 --prefix 指定标题重试）:", file=sys.stderr)
    for _m, name, d in recent_candidates():
        print(f"   · {name}", file=sys.stderr)
    sys.exit(1)

video = list_videos(found_dir)
if not video:
    print(f"❌ 目录 {found_dir} 下没有视频文件（mov/mp4/m4v/avi/mkv）", file=sys.stderr)
    sys.exit(1)

cover = find_cover(video)
print(video)
if cover:
    print(f"封面: {cover}")
PYEOF
exit $?
