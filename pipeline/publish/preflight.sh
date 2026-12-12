#!/usr/bin/env bash
# preflight.sh —— 发布前预检（2026-11-02）
#
# 为什么存在：
#   发布是整条链路里"一步走错就白干"的环节——上传到一半才发现没封面、标题超长、
#   成片其实是上一版、ego 没登录，前面 20 分钟的剪辑和渲染就白费了。
#   以前这些检查散在文档文字里，靠 Agent 逐条记得做。
#
# 用法：
#   bash pipeline/publish/preflight.sh <剪口播工作区>
#   bash pipeline/publish/preflight.sh <剪口播工作区> --video <成片路径>   # 指定成片
#   bash pipeline/publish/preflight.sh <剪口播工作区> --platform 小红书    # 只查单平台
#
# 退出码：0 可以发布（可能有 ⚠️）· 1 有 ❌ 必须修 · 2 用法错误
#
# 只做检查，不发布、不改文件。

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

WS="${1:-}"
[ -z "$WS" ] && { echo "用法: bash preflight.sh <剪口播工作区> [--video <成片>] [--platform all|视频号|抖音|小红书]" >&2; exit 2; }
shift || true

VIDEO=""
PLATFORM="all"
while [ $# -gt 0 ]; do
  case "$1" in
    --video)    VIDEO="${2:-}"; shift 2 ;;
    --platform) PLATFORM="${2:-all}"; shift 2 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

# 允许传工作区上层目录
if [ ! -d "$WS/3_审核" ] && [ -d "$WS/剪口播/3_审核" ]; then WS="$WS/剪口播"; fi
[ -d "$WS/3_审核" ] || { echo "❌ 不像剪口播工作区：$WS" >&2; exit 2; }

PKG="$WS/4_发布包"
FAILS=0; WARNS=0
ok()   { printf '  ✅ %s\n' "$*"; }
bad()  { printf '  ❌ %s\n' "$*"; FAILS=$((FAILS+1)); }
warn() { printf '  ⚠️  %s\n' "$*"; WARNS=$((WARNS+1)); }
step() { printf '\n▶ %s\n' "$*"; }

echo "▶ 发布前预检：$WS"

# ── 1. 成片 ────────────────────────────────────────────────────
step "1. 成片"
if [ -z "$VIDEO" ]; then
  # 与 run_publish_all.sh 一致：优先 *_4K.mp4，否则目录里最大的视频
  VIDEO="$(ls -t "$PKG"/*_4K.mp4 2>/dev/null | head -1 || true)"
  if [ -z "$VIDEO" ]; then
    VIDEO="$(find "$PKG" -maxdepth 1 -type f \( -name '*.mp4' -o -name '*.mov' -o -name '*.m4v' \) \
              ! -name '*封面*' -print0 2>/dev/null | xargs -0 ls -S 2>/dev/null | head -1 || true)"
  fi
fi
if [ -z "$VIDEO" ] || [ ! -f "$VIDEO" ]; then
  bad "4_发布包/ 里没有成片（先 finalize_concat 或从剪映导出）"
else
  MB=$(python3 -c "import os,sys;print(round(os.path.getsize(sys.argv[1])/1048576,1))" "$VIDEO" 2>/dev/null || echo 0)
  if python3 -c "import sys;sys.exit(0 if float(sys.argv[1])>=10 else 1)" "${MB:-0}" 2>/dev/null; then
    ok "成片 $(basename "$VIDEO") · ${MB}MB"
  else
    bad "成片仅 ${MB}MB（疑似坏文件或导出中断）：$(basename "$VIDEO")"
  fi
  # 时长 vs 字幕末条
  DUR=$(ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "$VIDEO" 2>/dev/null || echo "")
  LAST=$(python3 - "$WS/3_审核/subtitles_final.json" <<'PY' 2>/dev/null || echo ""
import json,sys
try:
    d=json.load(open(sys.argv[1],encoding='utf-8'))
    print(round(float(d['cues'][-1]['end']),2))
except Exception: print("")
PY
)
  if [ -n "$DUR" ] && [ -n "$LAST" ]; then
    if python3 -c "import sys;d=float(sys.argv[1]);l=float(sys.argv[2]);sys.exit(0 if abs(d-l)<=2.0 else 1)" "$DUR" "$LAST" 2>/dev/null; then
      ok "时长 $(python3 -c "print(round(float('$DUR'),1))")s ≈ 字幕末条 ${LAST}s"
    else
      bad "时长 $(python3 -c "print(round(float('$DUR'),1))")s 与字幕末条 ${LAST}s 差超过 2s——可能导错版本"
    fi
  else
    warn "拿不到时长或字幕末条，无法核对"
  fi
  # 分辨率
  RES=$(ffprobe -v error -select_streams v:0 -show_entries stream=height -of default=noprint_wrappers=1:nokey=1 "$VIDEO" 2>/dev/null || echo "")
  if [ -n "$RES" ]; then
    if [ "$RES" -ge 1080 ] 2>/dev/null; then ok "分辨率 ${RES}p"; else bad "分辨率仅 ${RES}p（别发 720p 以下）"; fi
  fi
fi

# ── 2. 封面 ────────────────────────────────────────────────────
step "2. 封面"
COVER=""
for c in "$PKG/封面.jpg" "$PKG/封面.png" "$WS/3_审核/draft_cover.jpg"; do
  [ -f "$c" ] && { COVER="$c"; break; }
done
if [ -n "$COVER" ]; then
  ok "封面 $(basename "$COVER")（$(python3 -c "import os,sys;print(round(os.path.getsize(sys.argv[1])/1024))" "$COVER" 2>/dev/null || echo '?')KB）"
else
  warn "没找到封面（平台会用首帧；要自定义封面先出 draft_cover.jpg 或放 封面.jpg 进 4_发布包）"
fi

# ── 3. 平台标题 ────────────────────────────────────────────────
step "3. 平台标题（平台标题.json）"
TITLE_JSON="$PKG/平台标题.json"
if [ "${PLATFORM}" = "抖音" ]; then
  ok "抖音用正文首句作标题，无需平台标题.json"
elif [ ! -f "$TITLE_JSON" ]; then
  if [ "$PLATFORM" = "all" ] || [ "$PLATFORM" = "小红书" ] || [ "$PLATFORM" = "视频号" ]; then
    warn "缺 平台标题.json → 脚本会退回规则截断，容易出残句。建议让 Agent 写一份"
  fi
else
  if ! python3 - "$TITLE_JSON" <<'PY'
import json,sys
p=sys.argv[1]
try:
    d=json.load(open(p,encoding='utf-8'))
except Exception as e:
    print(f"  ❌ 平台标题.json 解析失败：{e}"); sys.exit(1)
lim={'小红书':20,'视频号':16}
bad=0
for k,v in d.items():
    v=str(v).strip()
    if k in lim:
        if not v:
            print(f"  ❌ {k}标题为空"); bad=1
        elif len(v)>lim[k]:
            print(f"  ❌ {k}标题 {len(v)} 字 > {lim[k]}：「{v}」"); bad=1
        else:
            print(f"  ✅ {k}标题 {len(v)}/{lim[k]} 字：「{v}」")
    else:
        print(f"  ⚠️  未知平台键 {k}（只认 小红书/视频号）")
sys.exit(1 if bad else 0)
PY
  then
    FAILS=$((FAILS+1))
  fi
fi

# ── 4. 发布文案 ────────────────────────────────────────────────
step "4. 发布文案"
MDF="$PKG/发布文案.md"
if [ -f "$MDF" ]; then
  N=$(grep -c '^#' "$MDF" 2>/dev/null || echo 0)
  ok "发布文案.md 存在（${N} 个段落标题）"
  if grep -q "非专业建议\|仅供参考" "$MDF" 2>/dev/null; then
    warn "正文里出现免责声明字样（用户明确不要）"
  fi
  if ! grep -q "#" "$MDF" 2>/dev/null; then
    warn "发布文案里没看到 #话题 标签"
  fi
else
  warn "还没有 发布文案.md（run_publish_all.sh 会现场生成）"
fi

# ── 5. 登录态（只对 ego 引擎）────────────────────────────────────
step "5. 浏览器登录态"
if command -v ego-browser >/dev/null 2>&1 || [ -d "$SKILL_ROOT/vendor" ]; then
  if [ -f "$SCRIPT_DIR/detect_profiles.py" ]; then
    OUT=$(python3 "$SCRIPT_DIR/detect_profiles.py" 2>&1 | tail -6 || true)
    if [ -n "$OUT" ]; then printf '%s\n' "$OUT" | sed 's/^/     /'; fi
    echo "     ↑ 登录态需人工在 Ego Browser 对应 Space 确认（脚本无法代登录）"
    warn "三平台登录态需人确认：抖音/小红书/视频号各在自己 Space 里已登录创作者中心"
  fi
else
  warn "没检测到 ego-browser，发布引擎可能需要 --spx-mode sau"
fi

# ── 6. 磁盘 ────────────────────────────────────────────────────
step "6. 磁盘余量"
if [ -n "$VIDEO" ] && [ -f "$VIDEO" ]; then
  NEED=$(python3 -c "import os,sys;print(round(os.path.getsize(sys.argv[1])*2/1048576))" "$VIDEO" 2>/dev/null || echo 0)
  AVAIL=$(df -m "$PKG" | awk 'NR==2{print $4}')
  if [ "${AVAIL:-0}" -gt "${NEED:-0}" ] 2>/dev/null; then
    ok "剩余 ${AVAIL}MB ≥ 需要 ${NEED}MB"
  else
    warn "剩余 ${AVAIL}MB < 建议 ${NEED}MB（成片体积×2）"
  fi
fi

# ── 结论 ───────────────────────────────────────────────────────
echo ""
if [ "$FAILS" -gt 0 ]; then
  echo "⛔ 预检未通过：${FAILS} 项失败 / ${WARNS} 项警告 —— 先修再发"
  exit 1
fi
if [ "$WARNS" -gt 0 ]; then
  echo "✅ 可以发布（${WARNS} 项警告需留意）"
else
  echo "✅ 全项通过，可以发布"
fi
exit 0
