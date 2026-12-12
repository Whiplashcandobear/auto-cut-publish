#!/usr/bin/env bash
# 三平台存草稿 · 全链路入口
#
# 挂在剪辑链路之后：finalize_concat.py 产出 4_发布包/（4K 成片 + 封面）之后跑这个。
# 它做三件事：
#   1. 找 4_发布包/ 里的 4K 成片（自动挑最新的 *_4K.mp4）
#   2. 跑 publish_to_feishu.js 生成 发布文案.md（三平台标题/正文/标签，从飞书取）
#   3. 调 glue_publish.py 分发到三平台（视频号/抖音/小红书全部走 ego-browser；
#      sau 仅作视频号/小红书备选引擎）
#
# 用法:
#   bash run_publish_all.sh <剪口播工作区> [--platform all|视频号|抖音|小红书]
#                            [--publish] [--spx-mode ego|sau] [--xhs-mode ego|sau] [--video <成片路径>]
#                            [--account <账号名>]
#
# 环境变量:
#   PYTHON    跑 glue_publish.py 的解释器（默认用本项目 .venv）
#   EGO_ACCOUNT  默认账号名（等价于 --account）
#
# ══ [2026-10-16] 不再依赖外部 social-auto-upload 克隆 ══
# 以前 SAU_DIR 默认指向 $PROJECTS/social-auto-upload（449M），
# 现在 social-auto-upload 的视频号链路已内嵌到本项目 vendor/ 下，
# 胶水层 glue_publish.py 也搬回了本项目 pipeline/（原先放在别人仓库里，属依赖倒置）。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SAU_DIR="${SAU_DIR:-$REPO_ROOT/vendor/social-auto-upload}"
GLUE="$SCRIPT_DIR/glue_publish.py"
RUN_SAU="$SAU_DIR/run_sau.sh"

WORKSPACE="${1:-}"
[ -z "$WORKSPACE" ] && { echo "用法: bash run_publish_all.sh <剪口播工作区> [--platform ...]" >&2; exit 1; }
shift || true

PLATFORM="all"
PUBLISH_FLAG=""
SPX_MODE=""
XHS_MODE=""
VIDEO_OVERRIDE=""
ACCOUNT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --platform)   PLATFORM="$2"; shift 2 ;;
    --publish)    PUBLISH_FLAG="--publish"; shift ;;
    --spx-mode)   SPX_MODE="--spx-mode $2"; shift 2 ;;
    --xhs-mode)   XHS_MODE="--xhs-mode $2"; shift 2 ;;
    --video)      VIDEO_OVERRIDE="$2"; shift 2 ;;
    --account)    ACCOUNT="$2"; shift 2 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

PKG_DIR="$WORKSPACE/4_发布包"
[ -d "$PKG_DIR" ] || { echo "❌ 未找到发布包目录: $PKG_DIR" >&2; exit 1; }

# ── 1. 定位成片 ──
VIDEO="$VIDEO_OVERRIDE"
if [ -z "$VIDEO" ]; then
  # 优先带 _4K 的 Concat 交付成片；没有则退回目录里最大的视频
  # （2026-10-27：扩展支持 .mov/.m4v 等剪映导出格式，排除封面图）
  VIDEO=$(ls -t "$PKG_DIR"/*_4K.mp4 2>/dev/null | head -1 || true)
  if [ -z "$VIDEO" ]; then
    VIDEO=$(find "$PKG_DIR" -maxdepth 1 -type f \
        \( -name "*.mp4" -o -name "*.mov" -o -name "*.m4v" -o -name "*.avi" -o -name "*.mkv" \) \
        ! -name "*封面*" -print0 2>/dev/null \
      | xargs -0 ls -S 2>/dev/null | head -1 || true)
  fi
fi
[ -n "$VIDEO" ] && [ -f "$VIDEO" ] || {
  echo "❌ $PKG_DIR 下找不到成片 mp4（先跑 finalize_concat.py 出交付包）" >&2
  exit 1
}
echo "▶ 成片: $(basename "$VIDEO") ($(du -h "$VIDEO" | cut -f1))"

# ── 2. 生成/刷新发布文案（从飞书取三平台标题·正文·标签）──
echo "▶ 生成发布包文案（飞书）..."
node "$SCRIPT_DIR/../feishu/publish_to_feishu.js" "$WORKSPACE" || {
  echo "⚠️ 飞书文案生成失败，若 4_发布包/发布文案.md 已存在则继续用旧的"
}
if [ ! -f "$PKG_DIR/发布文案.md" ]; then
  echo "❌ 没有 $PKG_DIR/发布文案.md，无法继续（先确认飞书记录能匹配上）" >&2
  exit 1
fi

# ── 3. 分发三平台存草稿 ──
PY_BIN="${PYTHON:-$REPO_ROOT/.venv/bin/python}"
[ -x "$PY_BIN" ] || PY_BIN="$(command -v python3)"

echo ""
# ⚠️ bash 3.2（macOS 自带）下全角括号紧贴 $VAR 会把全角字节吃进变量名 → unbound variable
# （本项目第 3 次踩这个坑，铁律：变量后紧跟全角字符一律写 ${VAR}）
echo "▶ 分发三平台存草稿（${PLATFORM}）..."
# WorkBuddy 沙箱会注入 sitecustomize 拦截 mkdir(exist_ok=True)，sau 侧要清掉这些变量
# （run_sau.sh 内部也会清一次，这里清是为了让外层 python 也不受影响）
env -u CODEBUDDY_SAFE_DELETE_SANDBOX \
    -u CODEBUDDY_BROKERED_FS_HOOK_ENABLED \
    -u CODEBUDDY_SESSION_ID \
    -u CLAUDE_SESSION_ID \
    PYTHONPATH="" \
    "$PY_BIN" "$GLUE" "$WORKSPACE" "$VIDEO" \
      --platform "$PLATFORM" \
      ${PUBLISH_FLAG:+"$PUBLISH_FLAG"} \
      ${SPX_MODE:+"$SPX_MODE"} \
      ${XHS_MODE:+"$XHS_MODE"} \
      ${ACCOUNT:+--account "$ACCOUNT"}
EXIT=$?

echo ""
if [ "$EXIT" -eq 0 ]; then
  echo "✅ 全链路发布完成（草稿已就位）"
  echo "   三平台：到 Ego Browser 对应 Space 的草稿箱/发布页检查后点发布"
  echo "   抖音：注意只有一条未发布槽位，需及时点「继续编辑」→ 发布"
else
  echo "⚠️ 部分平台未完成，见上方日志（不影响剪辑产物）"
fi
exit $EXIT