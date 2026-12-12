#!/usr/bin/env bash
# doctor.sh —— 环境自检：一条命令告诉你「还缺什么、怎么装」
#
# 用法:
#   bash doctor.sh              # 全部检查
#   bash doctor.sh --render jianying|concat   # 只按指定渲染路径判定（默认自动）
#
# 退出码: 0 必需项齐全 · 1 有必需项缺失（看 ❌ 后面的修复命令）

set -uo pipefail
cd "$(dirname "$0")"
ROOT="$(pwd)"

RENDER="${RENDER:-}"
if [ "${1:-}" = "--render" ]; then RENDER="${2:-}"; fi
if [ -z "$RENDER" ] && [ -f "$ROOT/.env" ]; then
  RENDER="$(grep -E '^[[:space:]]*RENDER=' "$ROOT/.env" 2>/dev/null | tail -1 | sed -e 's/.*RENDER=//' -e 's/[[:space:]]*$//' | tr -d '\r')"
fi
RENDER="${RENDER:-jianying}"

OK=0; WARNS=0; FAILS=0
ok()   { printf '  ✅ %s\n' "$*"; OK=$((OK+1)); }
warn() { printf '  ⚠️  %s\n' "$*"; WARNS=$((WARNS+1)); }
bad()  { printf '  ❌ %s\n' "$*"; FAILS=$((FAILS+1)); }
fix()  { printf '      修复: %s\n' "$*"; }
step() { printf '\n▶ %s\n' "$*"; }

echo "▶ 口播自动剪辑发布 · 环境自检（$(basename "$ROOT")，渲染路径 RENDER=${RENDER}）"

# ── 1. 系统依赖（剪辑必需）────────────────────────────────────
step "1. 系统依赖"
for c in ffmpeg ffprobe; do
  if command -v "$c" >/dev/null 2>&1; then ok "${c}（$(command -v "$c")）"; else
    bad "缺 $c"; fix "macOS: brew install ffmpeg ／ Ubuntu: sudo apt install ffmpeg"
  fi
done
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "${NODE_MAJOR:-0}" -ge 18 ] 2>/dev/null; then ok "node $(node -v)"; else
    bad "node 版本过低（$([ -n "${NODE_MAJOR:-}" ] && echo v$NODE_MAJOR || echo 未知)）"; fix "升级到 Node ≥ 18（推荐 22）"
  fi
else bad "缺 node"; fix "安装 Node ≥ 18，https://nodejs.org/"; fi
if command -v python3 >/dev/null 2>&1; then ok "python3 $(python3 -V 2>&1 | awk '{print $2}')"; else
  bad "缺 python3"; fix "安装 Python ≥ 3.10"
fi

# ── 2. Python 依赖（venv）────────────────────────────────────
step "2. Python 依赖（.venv）"
PYBIN="$ROOT/.venv/bin/python"
if [ -x "$PYBIN" ]; then
  ok ".venv 已存在"
  MISSING="$("$PYBIN" - <<'PY' 2>/dev/null
import importlib
mods = ["pymediainfo", "imageio", "cv2", "cryptography"]
print(",".join(m for m in mods if importlib.util.find_spec(m) is None))
PY
)"
  if [ -z "$MISSING" ]; then ok "Python 包齐全（pymediainfo / imageio / opencv / cryptography）"
  else bad "缺 Python 包: $MISSING"; fix "bash setup.sh（或 $PYBIN -m pip install -r 依赖）"; fi
else
  bad "未建 .venv"; fix "bash setup.sh"
fi

# ── 3. 转录密钥 ──────────────────────────────────────────────
step "3. 语音识别（转录必需）"
if [ -n "${VOLCENGINE_API_KEY:-}" ]; then ok "VOLCENGINE_API_KEY（环境变量）"
elif [ -f "$ROOT/.env" ] && grep -q '^VOLCENGINE_API_KEY=.\+' "$ROOT/.env" 2>/dev/null; then ok "VOLCENGINE_API_KEY（.env）"
else bad "没有 VOLCENGINE_API_KEY"; fix "cp .env.example .env 并填入火山引擎 key（https://console.volcengine.com/）"; fi

# ── 4. 渲染路径 ──────────────────────────────────────────────
step "4. 渲染（按 RENDER=$RENDER 判定）"
if [ "$RENDER" = "concat" ]; then
  if command -v concat-cli >/dev/null 2>&1; then ok "concat-cli（$(command -v concat-cli)）"
  else bad "缺 concat-cli"; fix "bash pipeline/render/setup_concat.sh（需要 Rust/cargo）"; fi
  command -v cargo >/dev/null 2>&1 && ok "cargo 可用" || warn "没有 cargo（重装 concat-cli 时才需要）"
else
  if [ -d "/Applications/VideoFusion-macOS.app" ] || [ -d "/Applications/剪映专业版.app" ]; then ok "剪映已安装"
  else warn "没检测到剪映（路径 A 需要剪映专业版；只想全 CLI 出片就改用 RENDER=concat）"; fi
fi

# ── 5. BGM 曲库 ─────────────────────────────────────────────
step "5. BGM 曲库"
BGM_N="$(ls -1 "$ROOT"/bgm/library/*.mp3 2>/dev/null | wc -l | tr -d ' ')"
if [ "${BGM_N:-0}" -ge 1 ]; then ok "曲库 $BGM_N 首"
else warn "曲库为空（不影响出片，只是没有 BGM）"; fix "python3 pipeline/bgm/build_library.py"; fi

# ── 6. 可选：飞书文案表 ─────────────────────────────────────
step "6. 可选：飞书文案表"
if [ -f "$ROOT/pipeline/feishu/feishu_config.json" ]; then ok "已配置 feishu_config.json"
else warn "未配置（自动走本地文案 / ASR-only，仍可剪辑）"; fix "cp pipeline/feishu/feishu_config.example.json pipeline/feishu/feishu_config.json 并填表信息"; fi

# ── 7. 发布：视频号 ─────────────────────────────────────────
step "7. 发布 · 视频号"
if command -v ego-browser >/dev/null 2>&1; then
  ok "ego-browser CLI（ego lite 已装）"
  if pgrep -f "ego lite" >/dev/null 2>&1; then ok "ego lite 正在运行"; else warn "ego lite 未运行（发布脚本会自动拉起）"; fi
else
  warn "没检测到 ego-browser：视频号可改用 sau 引擎（--spx-mode sau），抖音/小红书仍需 ego lite"
  fix "安装 ego lite：https://lite.ego.app/（装好后终端应能用 ego-browser）"
fi
if [ -x "$ROOT/.venv/bin/python" ] && "$ROOT/.venv/bin/python" -c "import patchright" >/dev/null 2>&1; then
  ok "patchright（sau 备选引擎可用）"
else
  warn "没装 patchright（sau 备选链路不可用）"; fix "bash setup.sh 会在 .venv 里装 patchright"
fi
COOKIE_N="$(ls -1 "$ROOT"/vendor/social-auto-upload/cookies/*.json 2>/dev/null | wc -l | tr -d ' ')"
if [ "${COOKIE_N:-0}" -ge 1 ]; then ok "sau cookie 已有 $COOKIE_N 份"
else warn "sau 还没登录过（用时先扫码：bash vendor/social-auto-upload/run_sau.sh login --account default --no-headless）"; fi

# ── 8. 发布：抖音 / 小红书 ─────────────────────────────────
step "8. 发布 · 抖音 / 小红书"
if command -v ego-browser >/dev/null 2>&1; then ok "ego-browser 可用（抖音 / 小红书 / 视频号默认引擎）"
else warn "缺 ego-browser（抖音 / 小红书无法发布；视频号可用 sau 备选）"; fix "安装 ego lite：https://lite.ego.app/"; fi

# ── 9. 多账号表 ─────────────────────────────────────────────
step "9. 可选：多账号表"
if [ -f "$ROOT/pipeline/publish/accounts.json" ]; then ok "accounts.json 已配置"
else warn "未配置（单账号自动探测流程仍可用）"; fix "cp pipeline/publish/accounts.example.json pipeline/publish/accounts.json 后填写"; fi

printf '\n── 结果: %d 项通过 · %d 项提醒 · %d 项缺失 ──\n' "$OK" "$WARNS" "$FAILS"
if [ "$FAILS" -gt 0 ]; then
  echo "有必需项缺失，按上面的「修复」命令处理后再跑一次 bash doctor.sh"
  exit 1
fi
echo "必需项齐全。下一步：RUN_STAGE=analysis bash pipeline/run_cut.sh <视频>"
