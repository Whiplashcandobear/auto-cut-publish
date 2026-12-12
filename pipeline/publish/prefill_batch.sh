#!/bin/bash
# 批量预填：多条视频各开一个 ego task space，全部停在发布页待用户逐个接管。
#
# 为什么需要它：
#   prefill 模式（上传+填好标题/描述/标签，不点暂存也不点发布）下，
#   抖音那类「草稿 = 有时限的续传点 + 只有一条槽位」的平台，多条视频必须各自占一个
#   浏览器空间，否则后一条会把前一条的编辑页顶掉。批量脚本保证：
#     ① 每条视频强制新建独立 space（forceNewSpace=1）
#     ② 每个 space 用「平台·视频名」命名，用户在 Ego Lite 里一眼认领
#     ③ 跑完汇总出「space #id ↔ 视频」对照表
#
# 用法:
#   bash prefill_batch.sh --manifest <清单文件> [--platform 抖音] [--limit N] [--dry-run] [--account 账号名]
#
# 清单文件格式（每行一条，# 开头是注释）:
#   <剪口播工作区路径>|<成片.mp4 路径>
#   可选第三列账号: <工作区>|<成片>|<账号名>（覆盖全局 --account）
#
# 生成清单的小工具:
#   bash prefill_batch.sh --scan <输出根目录> > /tmp/manifest.txt
#     —— 扫出所有含 4_发布包/ 且目录下有 *_4K.mp4 的工作区
#
# 示例:
#   bash prefill_batch.sh --manifest /tmp/manifest.txt --platform 抖音

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
RUN_PUBLISH="$SCRIPT_DIR/run_publish.sh"
WORK_ROOT="${WORK_ROOT:-$HOME/Desktop/剪口播输出}"

MANIFEST=""
PLATFORM="抖音"
LIMIT=0
DRY_RUN=""
GEN_PACKAGE=0
ACCOUNT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --manifest) MANIFEST="$2"; shift 2 ;;
    --platform) PLATFORM="$2"; shift 2 ;;
    --limit) LIMIT="$2"; shift 2 ;;
    --dry-run) DRY_RUN="--dry-run"; shift ;;
    --gen-package) GEN_PACKAGE=1; shift ;;
    --account) ACCOUNT="$2"; shift 2 ;;
    --scan)
      # 扫描模式：产出清单供重定向保存
      SCAN_ROOT="${2:-$WORK_ROOT}"
      find "$SCAN_ROOT" -type d -name "4_发布包" -not -path "*/node_modules/*" 2>/dev/null | while read -r pkg; do
        ws="$(cd "$pkg/.." && pwd)"
        # 优先取 4_发布包 里的成片（mp4/mov/m4v…，排除封面图；2026-10-27 支持剪映导出 .mov），
        # 其次工作区 *_4K.mp4（Concat 产物）
        v="$(ls -1 "$pkg"/*_4K.mp4 2>/dev/null | head -1)"
        if [ -z "$v" ]; then
          v="$(find "$pkg" -maxdepth 1 -type f \
              \( -name "*.mp4" -o -name "*.mov" -o -name "*.m4v" -o -name "*.avi" -o -name "*.mkv" \) \
              ! -name "*封面*" -print0 2>/dev/null \
            | xargs -0 ls -S 2>/dev/null | head -1)"
        fi
        if [ -z "$v" ]; then v="$(find "$ws" -maxdepth 4 -name "*_4K.mp4" -not -path "*/node_modules/*" 2>/dev/null | head -1)"; fi
        [ -z "$v" ] && continue
        # 有发布文案 = 可直接用；只有成片 = 批量时会用 --gen-package 自动补
        if [ -f "$pkg/发布文案.md" ]; then
          echo "${ws}|${v}"
        else
          echo "${ws}|${v}    # ⚠️ 缺 发布文案.md（需 --gen-package 自动补，或先手动跑 publish_to_feishu.js）"
        fi
      done
      exit 0
      ;;
    -h|--help) sed -n '2,32p' "$0"; exit 0 ;;
    *) echo "未知参数: $1（--help 查看用法）" >&2; exit 1 ;;
  esac
done

if [ -z "$MANIFEST" ]; then
  echo "用法: bash prefill_batch.sh --manifest <清单文件> [--platform 抖音] [--limit N]" >&2
  echo "      生成清单: bash prefill_batch.sh --scan <输出根目录> > /tmp/manifest.txt" >&2
  exit 1
fi
if [ ! -f "$MANIFEST" ]; then
  echo "❌ 清单文件不存在: $MANIFEST" >&2
  exit 1
fi
if [ ! -f "$RUN_PUBLISH" ]; then
  echo "❌ 未找到 $RUN_PUBLISH" >&2
  exit 1
fi

# —— 读入清单 ——
ITEMS=()
while IFS= read -r raw || [ -n "$raw" ]; do
  line="$(printf '%s' "$raw" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  [ -z "$line" ] && continue
  case "$line" in \#*) continue ;; esac
  # 去掉行尾注释（--scan 会输出「 # ⚠️ 缺…」这类提示），只认「空格+#」
  line="$(printf '%s' "$line" | sed -e 's/[[:space:]]#.*$//' -e 's/[[:space:]]*$//')"
  [ -z "$line" ] && continue
  if [ "$line" = "${line#*|}" ]; then
    echo "⚠️ 跳过格式错误行（需要 工作区|视频）: $line" >&2
    continue
  fi
  ITEMS+=("$line")
done < "$MANIFEST"

TOTAL=${#ITEMS[@]}
if [ "$TOTAL" = "0" ]; then
  echo "❌ 清单里没有有效条目" >&2
  exit 1
fi
if [ "$LIMIT" -gt 0 ] && [ "$LIMIT" -lt "$TOTAL" ]; then TOTAL="$LIMIT"; fi

echo "═══════════════════════════════════════"
echo "  批量预填 · ${PLATFORM}"
echo "═══════════════════════════════════════"
echo "  清单: ${MANIFEST}（${TOTAL} 条）"
echo "  模式: prefill（上传+填表，不点暂存/发布，页面保留待接管）"
[ -n "$DRY_RUN" ] && echo "  ⚠️ dry-run：不实际操作浏览器"
echo ""

SUMMARY_FILE="$(dirname "$MANIFEST")/prefill_batch_summary.txt"
: > "$SUMMARY_FILE"

BATCH_TS="$(date +%Y%m%d_%H%M%S)"
declare -a MAP_SPACE=() MAP_VIDEO=() MAP_TITLE=() MAP_STATUS=()

ok_count=0
idx=0
for item in "${ITEMS[@]}"; do
  idx=$((idx + 1))
  [ "$idx" -gt "$TOTAL" ] && break

  WS="${item%%|*}"
  REST="${item#*|}"
  VIDEO="${REST%%|*}"
  ROW_ACCT="${REST#*|}"
  [ "$ROW_ACCT" = "$REST" ] && ROW_ACCT=""   # 没有第三列
  [ -n "$ROW_ACCT" ] && ROW_ACCOUNT="$ROW_ACCT" || ROW_ACCOUNT="$ACCOUNT"
  VNAME="$(basename "$VIDEO")"

  echo "─────────────────────────────────────"
  echo "  [${idx}/${TOTAL}] ${VNAME}"
  echo "─────────────────────────────────────"

  if [ ! -f "$VIDEO" ]; then echo "  ❌ 成片不存在，跳过"; MAP_SPACE+=("-"); MAP_VIDEO+=("$VNAME"); MAP_TITLE+=("-"); MAP_STATUS+=("成片缺失"); continue; fi

  # 缺发布包时按需自动补（--gen-package）
  if [ ! -f "$WS/4_发布包/发布文案.md" ]; then
    if [ "$GEN_PACKAGE" = "1" ]; then
      echo "  · 缺 发布文案.md → 自动生成（publish_to_feishu.js）..."
      node "$SCRIPT_DIR/../feishu/publish_to_feishu.js" "$WS" 2>&1 | tail -6
    else
      echo "  ❌ 无发布文案（先跑 publish_to_feishu.js，或加 --gen-package 自动补），跳过"
      MAP_SPACE+=("-"); MAP_VIDEO+=("$VNAME"); MAP_TITLE+=("-"); MAP_STATUS+=("无发布包"); continue
    fi
  fi
  if [ ! -f "$WS/4_发布包/发布文案.md" ]; then
    echo "  ❌ 发布包仍未生成，跳过"
    MAP_SPACE+=("-"); MAP_VIDEO+=("$VNAME"); MAP_TITLE+=("-"); MAP_STATUS+=("无发布包"); continue
  fi

  # 每条用独立的 config / log：串行执行也不互相覆盖，失败时还能单独复盘
  CFG="/tmp/koubo-publish-cfg-${idx}.json"
  LOG="/tmp/koubo-publish-log-${idx}.txt"
  SPACE_LABEL="${PLATFORM}·$(basename "$VIDEO" .mp4)"

  ACCT_FLAG=""
  [ -n "$ROW_ACCOUNT" ] && ACCT_FLAG="--account $ROW_ACCOUNT"
  PUBLISH_CONFIG="$CFG" RUN_LOG="$LOG" \
    bash "$RUN_PUBLISH" "$WS" "$VIDEO" \
      --platform "$PLATFORM" --prefill --new-space --keep-open \
      --space-name "$SPACE_LABEL" $ACCT_FLAG $DRY_RUN
  st=$?

  # 抽出 space id（机器可读行 SPACE_MAPPING 是 JSON）
  sid=""
  if [ -f "$LOG" ] && grep -q '^SPACE_MAPPING ' "$LOG" 2>/dev/null; then
    sid="$(grep '^SPACE_MAPPING ' "$LOG" | tail -1 | sed 's/^SPACE_MAPPING //' \
           | python3 -c 'import sys,json; d=json.loads(sys.stdin.read()); print(d.get("spaceId","") or "")' 2>/dev/null || echo '')"
  fi
  [ -z "$sid" ] && sid="-"

  title="$(grep -m1 '^标题:' "$WS/4_发布包/发布文案.md" 2>/dev/null | sed 's/^标题: *//' | cut -c1-24)"
  if [ $st -eq 0 ]; then status="已预填"; ok_count=$((ok_count + 1)); else status="失败(exit=$st)"; fi

  MAP_SPACE+=("$sid"); MAP_VIDEO+=("$VNAME"); MAP_TITLE+=("${title:--}"); MAP_STATUS+=("$status")
  echo ""
done

# —— 汇总 ——
{
  echo "批量预填汇总  ${BATCH_TS}"
  echo "平台: ${PLATFORM}"
  for i in "${!MAP_VIDEO[@]}"; do
    echo "  space #${MAP_SPACE[$i]}  ${MAP_STATUS[$i]}  ${MAP_VIDEO[$i]}  ${MAP_TITLE[$i]}"
  done
} | tee "$SUMMARY_FILE"

echo ""
echo "═══════════════════════════════════════"
echo "  接管对照表"
echo "═══════════════════════════════════════"
for i in "${!MAP_VIDEO[@]}"; do
  echo "  space #${MAP_SPACE[$i]}  [${MAP_STATUS[$i]}]  ${MAP_VIDEO[$i]}"
  echo "      标题: ${MAP_TITLE[$i]}"
done
echo ""
echo "  ✅ ${ok_count}/${TOTAL} 条已预填并停在发布页"
echo "  📄 汇总已写入: ${SUMMARY_FILE}"
echo ""
echo "  接下来：在 Ego Lite 里按上表逐个切到对应 space，检查内容后自己点发布。"
echo "         发布完告诉我，我再回写飞书「是否发布」。"
exit 0
