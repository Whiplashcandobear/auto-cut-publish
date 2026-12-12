#!/bin/bash
# 自动发布封装：调 ego-browser nodejs 运行 publish_platform.js
#
# 用法:
#   bash run_publish.sh <BASE_DIR/剪口播> <成片.mp4> [选项]
#
# 选项:
#   --platform 抖音|小红书|视频号|all   只发单平台（默认 all）
#   --save-draft                       只存草稿（默认，风控安全档）
#   --publish                          立即发布（需用户显式确认）
#   --prefill                          只填好视频/标题/描述/标签，**不点暂存也不点发布**，
#                                      页面保留待用户接管检查后自行发布（抖音默认模式）
#   --dry-run                          只打印将要做的事
#   --keep-open                        操作完成后浏览器停在草稿箱页且不关闭（默认开，便于用户立即接管）
#   --close                            操作完关闭浏览器（旧行为）
#   --new-space                        批量模式：强制新建独立 task space（不复用已有 space）
#   --space-name NAME                  新建空间时用的显示名（建议带视频标识，便于用户认领）
#
# 示例:
#   bash run_publish.sh /path/to/剪口播 /path/to/final_4k.mp4
#   bash run_publish.sh /path/to/剪口播 /path/to/final_4k.mp4 --platform 抖音 --dry-run
#   bash run_publish.sh /path/to/剪口播 /path/to/final_4k.mp4 --publish
#   bash run_publish.sh /path/to/剪口播 /path/to/final_4k.mp4 --platform 抖音 --prefill --new-space

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PUBLISH_SCRIPT="$SCRIPT_DIR/publish_platform.js"
# 允许外层覆盖（批量串行执行时可避免多条视频互相踩同一个配置文件）
CONFIG_FILE="${PUBLISH_CONFIG:-/tmp/koubo-publish-config.json}"

if ! command -v ego-browser &>/dev/null; then
  echo "❌ 未找到 ego-browser 命令，请确认 ego lite 已安装并完成 onboarding"
  echo "   安装: sh skills/ego-browser/scripts/install.sh"
  exit 1
fi

# ══ [2026-10-17] ego lite 就绪保障：预检 → 启动 → 连接验证 → 失败自动重启自愈 ══
# 背景：`ego-browser nodejs` 需要连 ego lite 的本地服务。两坑（均实测）：
#   ① app 未运行/服务未就绪时 CLI 无限等待（24 分钟不返回）；
#   ② app 长时运行 / space 大量堆积后服务退化，CLI 连接变卡（重装后亦复现，重启 app 即恢复）。
# 处理：调用前确保 app 运行，并**限时验证 CLI 连接**；连接失败自动重启 app 重试（2 轮），
#       而非把卡顿带进正式发布（原 EGO_CALL_TIMEOUT=300 只是最后兜底）。
ensure_ego_lite_ready() {
  local APP="/Applications/ego lite.app"
  local APP_PROC="/Applications/ego lite.app/Contents/MacOS/ego lite"
  local TIMEOUT="${EGO_READY_TIMEOUT:-120}"
  local EGO_CHECK_TIMEOUT="${EGO_CHECK_TIMEOUT:-20}"
  local waited=0

  # 限时验证 CLI 能否连上 app 服务（连接退化时 CLI 会无限等待 → sleep-kill 兜底）
  ego_cli_ok() {
    set +e
    ego-browser nodejs -e 'console.log(1)' >/dev/null 2>&1 &
    local EP=$!
    ( sleep "$EGO_CHECK_TIMEOUT" && kill -9 "$EP" 2>/dev/null ) &
    local W=$!
    wait "$EP" 2>/dev/null
    local rc=$?
    kill "$W" 2>/dev/null
    set -e
    [ "$rc" = "0" ]
  }

  # app 未运行 → 启动并等待出现
  if ! pgrep -f "^${APP_PROC}" >/dev/null 2>&1; then
    echo "  ▶ ego lite 未运行，启动中（服务模式 --startup-ego-browser-service）..."
    if [ ! -d "$APP" ]; then
      echo "  ❌ 未找到 $APP，请先安装 ego lite（官网 https://lite.ego.app/）" >&2
      return 1
    fi
    # --startup-ego-browser-service：启动即注册 ego-browser 服务（其 Helper 监听 localhost:3999）
    open -a "$APP" --args --startup-ego-browser-service || {
      echo "  ❌ 启动 ego lite 失败（open -a 返回非零）" >&2; return 1
    }
    while [ "$waited" -lt "$TIMEOUT" ]; do
      pgrep -f "^${APP_PROC}" >/dev/null 2>&1 && break
      sleep 3; waited=$((waited + 3))
    done
    if ! pgrep -f "^${APP_PROC}" >/dev/null 2>&1; then
      echo "  ❌ 等待 ego lite 启动超时（${TIMEOUT}s）。请手动打开 ego lite 完成登录/授权后重跑。" >&2
      return 1
    fi
    sleep 5   # 等服务注册完成
  else
    echo "  ✅ ego lite 已在运行"
  fi

  # 连接自愈：验证 CLI；失败 → 重启 app 重试（最多 2 轮）
  local round
  for round in 1 2; do
    if ego_cli_ok; then
      echo "  ✅ ego-browser 连接正常（CLI 秒回）"
      return 0
    fi
    echo "  ⚠️ CLI 连接异常（第 ${round}/2 轮），重启 ego lite..."
    osascript -e 'tell application "ego lite" to quit' >/dev/null 2>&1
    sleep 3
    pkill -f "^${APP_PROC}" 2>/dev/null
    sleep 2
    open -a "$APP" --args --startup-ego-browser-service
    sleep 12
  done
  echo "  ❌ ego lite 重启后 CLI 仍无法连接。请手动打开 ego lite 检查登录/授权状态后重跑。" >&2
  return 1
}

ensure_ego_lite_ready || exit 1

# 解析参数
BASE_DIR=""
VIDEO_FILE=""
PLATFORM="all"
MODE="save-draft"
DRY_RUN=""
# [2026-10-15] 默认保留浏览器窗口：用户要求「操作完能立即接管页面」
KEEP_OPEN="${KEEP_OPEN:-1}"
# [2026-10-16] 抖音默认走 prefill：它的「暂存离开」是有时限的续传点且只有一条槽位，
# 不提交就不会占用槽位/不会过期，还能多空间并行批量预填。其余平台仍存草稿。
PREFILL_ALL="${PREFILL_ALL:-}"   # 空=按平台默认；设 0 则全部平台都用 save-draft
NEW_SPACE=0
SPACE_NAME=""
# [2026-11-28] 多账号：--account <账号名> 按 accounts.json 的「账号→平台→profileId」发到指定账号
ACCOUNT=""
ACCOUNTS_FILE="$SCRIPT_DIR/accounts.json"
# 若给了 set -u，下面用 ${SPACE_NAME} 形式避免未赋值报错

while [ $# -gt 0 ]; do
  case "$1" in
    --platform) PLATFORM="$2"; shift 2 ;;
    --save-draft) MODE="save-draft"; shift ;;
    --publish) MODE="publish"; shift ;;
    --prefill) MODE="prefill"; shift ;;
    --save-draft-all) MODE="save-draft"; PREFILL_ALL=0; shift ;;
    --dry-run) DRY_RUN="true"; shift ;;
    --keep-open) KEEP_OPEN=1; shift ;;
    --close) KEEP_OPEN=0; shift ;;
    --new-space) NEW_SPACE=1; shift ;;
    --space-name) SPACE_NAME="$2"; shift 2 ;;
    --account) ACCOUNT="$2"; shift 2 ;;
    --list-accounts) {
        if [ -f "$ACCOUNTS_FILE" ]; then
          python3 - "$ACCOUNTS_FILE" <<'PYACCT'
import json,sys
d=json.load(open(sys.argv[1],encoding="utf-8"))["accounts"]
for name,plats in d.items():
    print(f"  {name}: " + ", ".join(f"{p}={pid}" for p,pid in plats.items()))
PYACCT
        else
          echo "  还没有 $ACCOUNTS_FILE"
        fi
        exit 0; } ;;
    *) if [ -z "$BASE_DIR" ]; then BASE_DIR="$1"; elif [ -z "$VIDEO_FILE" ]; then VIDEO_FILE="$1"; fi; shift ;;
  esac
done

if [ -z "$BASE_DIR" ]; then
  echo "用法: bash run_publish.sh <BASE_DIR/剪口播> <成片.mp4> [选项]"
  echo "选项: --platform <平台> --save-draft|--publish --dry-run"
  exit 1
fi

# ⚠️ ego-browser 沙箱对长路径（>~120字符）不稳定——建短符号链接
SHORT_BASE="/tmp/cut"
ln -sfn "$BASE_DIR" "$SHORT_BASE"
# ⚠️⚠️ [2026-10-16 修复「小红书草稿里是错视频」] 视频**不能**复制到 /tmp：
# ego-browser 有**独立的 /tmp 命名空间**，沙箱里读不到外层 /tmp 的文件。
# 实测 /tmp/cut-video.mp4（外层，436MB/123s）→ ego 沙箱视角「读不到 size」，
# 而沙箱 /tmp 里另有 tiny.mp4(215KB)/test-video.mp4(188MB) 等旧文件，
# 结果小红书收到的是错误视频（草稿箱里出现 0:05 彩条片），日志却打「✅ 视频已设入」。
# 正确做法：直接用**真实绝对路径**，不复制、不中转。
SHORT_VIDEO=""
if [ -n "$VIDEO_FILE" ]; then
  if [ -f "$VIDEO_FILE" ]; then
    REAL_VIDEO="$(cd "$(dirname "$VIDEO_FILE")" && pwd)/$(basename "$VIDEO_FILE")"
    SHORT_VIDEO="$REAL_VIDEO"
  else
    echo "❌ 成片不存在: $VIDEO_FILE" >&2
    exit 1
  fi
fi

# ── [2026-10-16] 模式按平台区分 ──
# 抖音默认 prefill（只填不提交，页面保留待接管）：
#   它的「暂存离开」是**有时限的续传点**（实测 4~6 分钟提示自行消失）且**只有一条槽位**，
#   连发两条会互相顶掉。不提交就不占槽位、不过期，还能多空间并行批量预填。
# 显式传 --publish/--prefill/--save-draft 时以显式值为准。
MODE_EXPLICIT=0
case "$MODE" in
  publish|prefill) MODE_EXPLICIT=1 ;;
esac
PREFILL_PLATFORMS='["抖音"]'
if [ "$MODE_EXPLICIT" = "1" ] || [ "$PREFILL_ALL" = "0" ]; then
  PREFILL_PLATFORMS='[]'
fi

# 写入配置文件（ego-browser nodejs 沙箱不继承环境变量，走文件传参）
SPACE_NAME_ESC="$(printf '%s' "$SPACE_NAME" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
# --space-name 没给时，用「平台 + 视频文件名」作为空间名，用户能在 Ego Lite 界面一眼认领
if [ "$NEW_SPACE" = "1" ] && [ -z "$SPACE_NAME_ESC" ]; then
  # 2026-10-27：剥任意扩展名（不再写死 .mp4，剪映导出 .mov 也适用）
  SPACE_NAME_ESC="${PLATFORM}·$(basename "${SHORT_VIDEO:-$VIDEO_FILE}")"
  SPACE_NAME_ESC="${SPACE_NAME_ESC%.*}"
fi

# ══ [2026-10-17] 动态探测登录 profile（不硬编码）══
# ego lite 升级/重装后 profile 会被重新映射（实测 0.6.0.12：原 Profile 6/7 → Profile 2），
# 硬编码 profileId 每次重装都要人工改。这里发布前扫 ego lite 数据目录 Cookies，
# 自动找出各平台登录态所在 profile，写入 profilesFile 供 publish_platform.js 覆盖；
# 探测失败（未登录/找不到数据目录）则回退脚本默认 profileId 并提示。
PROFILES_FILE="$(dirname "$CONFIG_FILE")/koubo-publish-profiles.json"
PROFILES_FIELD="null"
if command -v python3 &>/dev/null; then
  if python3 "$SCRIPT_DIR/detect_profiles.py" --out "$PROFILES_FILE" >/dev/null 2>&1; then
    PROFILES_FIELD="\"$PROFILES_FILE\""
  else
    echo "  ⚠️ 登录 profile 自动探测失败，回退到脚本默认 profileId（建议先在 ego lite 登录各平台）"
  fi
fi

# ══ [2026-11-28] 多账号：--account 把「账号 → 平台 → profileId」映射写进配置 ══
# accounts.json 结构：{"accounts": {"创作者": {"抖音":"Profile 2","小红书":"Profile 1"}, "小号": {"抖音":"Default"}}}
ACCOUNT_FIELD="null"
ACCOUNT_MAP_FIELD="null"
if [ -n "$ACCOUNT" ]; then
  if [ ! -f "$ACCOUNTS_FILE" ]; then
    echo "❌ 指定了 --account 「${ACCOUNT}」，但没有 ${ACCOUNTS_FILE}" >&2
    echo "   先建账号表：python3 - <<'PY' …（或用 --list-accounts 查看现有账号）" >&2
    exit 1
  fi
  ACCOUNT_MAP_FIELD="$(python3 - "$ACCOUNTS_FILE" "$ACCOUNT" "$PLATFORM" <<'PYACCT'
import json, sys
path, account, platform = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    data = json.load(open(path, encoding="utf-8"))
except Exception as e:
    print(f'{{"_error":"accounts.json 解析失败: {e}"}}'); sys.exit(0)
acc = (data.get("accounts") or {}).get(account)
if not acc:
    print(f'{{"_error":"accounts.json 里没有账号「{account}」"}}'); sys.exit(0)
print(json.dumps({account: acc}, ensure_ascii=False))
PYACCT
)"
  case "$ACCOUNT_MAP_FIELD" in
    *'"_error"'*)
      echo "❌ ${ACCOUNT_MAP_FIELD}" >&2
      exit 1 ;;
  esac
  ACCOUNT_ESC="$(printf '%s' "$ACCOUNT" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  ACCOUNT_FIELD="\"$ACCOUNT_ESC\""
  echo "  🎯 指定账号：${ACCOUNT}（${ACCOUNT_MAP_FIELD}）"
fi

cat > "$CONFIG_FILE" << CFGEOF
{
  "baseDir": "$SHORT_BASE",
  "videoFile": "$SHORT_VIDEO",
  "platform": "$PLATFORM",
  "mode": "$MODE",
  "prefillPlatforms": $PREFILL_PLATFORMS,
  "forceNewSpace": $([ "$NEW_SPACE" = "1" ] && echo "true" || echo "false"),
  "spaceName": $([ -n "$SPACE_NAME_ESC" ] && echo "\"$SPACE_NAME_ESC\"" || echo "null"),
  "dryRun": $([ "$DRY_RUN" = "true" ] && echo "true" || echo "false"),
  "account": $ACCOUNT_FIELD,
  "accountMap": $ACCOUNT_MAP_FIELD,
  "profilesFile": $PROFILES_FIELD
}
CFGEOF

# 运行 ego-browser 脚本（KEEP_OPEN 透传，控制是否保留浏览器窗口供用户接管）
echo "═══════════════════════════════════════"
echo "  ego-browser 自动发布"
echo "═══════════════════════════════════════"
PUB_EXIT=0
# stdout/stderr 一并落盘：批量模式下外层脚本要 grep '^SPACE_MAPPING ' 汇总「空间↔视频」对照
# ⚠️⚠️ [2026-10-16 修复「传了 PUBLISH_CONFIG 却仍跑成 dry-run」]
# ego-browser 沙箱**不继承环境变量**，publish_platform.js 里的 process.env.PUBLISH_CONFIG
# 永远是 undefined → 回退读默认的 /tmp/koubo-publish-config.json。
# 实测：本次用 PUBLISH_CONFIG=xxx.json 传路径，脚本却读到了上一轮 dry-run 留下的旧配置，
# 1 秒跑完、什么都没上传。所以多 instance 的配置不能靠 env 区分。
# ✅ 正确做法：把配置路径**直接 sed 注入脚本源码**再交给 ego-browser，绕过 env。
SOURCE="$(sed "s#/tmp/koubo-publish-config.json#$CONFIG_FILE#g" "$PUBLISH_SCRIPT")"

RUN_LOG="${RUN_LOG:-$(dirname "$CONFIG_FILE")/koubo-publish-run.log}"
# ══ [2026-10-17] 调用超时兜底 ══
# ego-browser 连接 app 服务可能长时间无响应（app 服务未就绪/登录态失效/版本异常），
# 直接挂起会拖死整条发布链。这里包一层超时：超时强制 kill 并落盘可执行的排查提示。
EGO_CALL_TIMEOUT="${EGO_CALL_TIMEOUT:-600}"
set +e
# [2026-11-07 修复] 原先 >"$RUN_LOG" 2>&1 把 nodejs 输出全缓冲到文件、最后才 cat，
# 导致外层 glue_publish.py 实时逐行读 stdout 时拿不到进度行，只能干等到 cat。
# 改用 tee 同时实时输出到 stdout + 落盘，外层能实时检测成功/失败标志。
KEEP_OPEN="$KEEP_OPEN" ego-browser nodejs -e "$SOURCE" 2>&1 | tee "$RUN_LOG" &
EGO_PID=$!
( sleep "$EGO_CALL_TIMEOUT" && kill -9 "$EGO_PID" 2>/dev/null && printf '\n⚠️ ego-browser 调用超时（%ss）已强制终止。\n   请检查：① ego lite 已打开并完成登录/授权 ② 手动验证连接：`ego-browser nodejs -e "console.log(1)"` 应秒回。\n   修复后重跑本命令即可。\n' "$EGO_CALL_TIMEOUT" >>"$RUN_LOG" ) &
WATCHER=$!
wait "$EGO_PID"
# 管道后台进程的退出码取管道第一个命令（nodejs）而非最后一个（tee）
PUB_EXIT=${PIPESTATUS[0]:-$?}
kill "$WATCHER" 2>/dev/null
set -e

# 把机器可读的「空间 ↔ 视频」映射行单独抽出来，方便批量脚本汇总
if grep -q '^SPACE_MAPPING ' "$RUN_LOG" 2>/dev/null; then
  echo ""
  echo "SPACES_BEGIN"
  grep '^SPACE_MAPPING ' "$RUN_LOG"
  echo "SPACES_END"
fi

if [ "$KEEP_OPEN" = "1" ] && [ "$PUB_EXIT" -eq 0 ]; then
  echo ""
  if [ "$MODE" = "prefill" ]; then
    echo "💡 页面已停在发布页且字段已预填 —— 切过去检查后自行点发布。"
    echo "   注意：抖音此刻尚未产生草稿，只有你点了「暂存离开/发布」才会落地。"
  else
    echo "💡 浏览器窗口已保留并停在草稿箱页面 —— 切过去就能直接接管点发布。"
  fi
  echo "   （下次不想保留可加 --close）"
elif [ "$PUB_EXIT" -ne 0 ]; then
  echo ""
  echo "⚠️ ego-browser 发布未成功（exit=${PUB_EXIT}），详见上方日志。"
  echo "   浏览器窗口可能仍开着供排查；修复后直接重跑本命令即可（不会重复上传）。"
fi

# 回写飞书「是否发布」
# ⚠️ prefill 模式**不回写**：我们只是把表单填好，既没存草稿也没发布，
#    标成「已发布」会让飞书台账失真（用户实际还没点那一下）。
if [ "$MODE" = "prefill" ]; then
  echo ""
  echo "· prefill 模式：跳过飞书回写（内容尚未落地；你点发布后我再回写）"
elif [ $PUB_EXIT -eq 0 ] && [ -z "$DRY_RUN" ]; then
  echo ""
  echo "═══════════════════════════════════════"
  echo "  回写飞书「是否发布」"
  echo "═══════════════════════════════════════"
  node "$SCRIPT_DIR/../feishu/publish_to_feishu.js" "$BASE_DIR" --published 2>&1 || echo "⚠️ 飞书回写失败（不影响发布结果）"
fi

exit $PUB_EXIT