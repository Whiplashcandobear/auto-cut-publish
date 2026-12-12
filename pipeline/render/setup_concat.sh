#!/usr/bin/env bash
# setup_concat.sh — 新机器初始化 Concat 无头渲染链（Phase 0① 固化）
# 步骤：检查 Rust → 克隆/更新 Concat 源码 → 写 pkg-config shim（brew 装不了时的替代）
#       → cargo build concat-cli → 启动 serve（固定 token）→ 打印 MCP 注册信息
# 用法: bash setup_concat.sh [--skip-build]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(dirname "$HERE")"
CONCAT_SRC="${CONCAT_SRC:-$HOME/project/Concat}"
TOKEN_FILE="${CONCAT_TOKEN_FILE:-$HOME/.concat_api_token}"
SHIM_SRC="$HERE/pkg-config-shim.py"

echo "▶ 1/5 检查 Rust 工具链"
if ! command -v cargo >/dev/null; then
  echo "❌ 缺少 cargo。安装："
  echo "   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y"
  exit 1
fi
echo "✓ $(cargo --version)"

echo "▶ 2/5 克隆/更新 Concat 源码 → $CONCAT_SRC"
if [ -d "$CONCAT_SRC/.git" ]; then
  git -C "$CONCAT_SRC" -c http.proxy=http://127.0.0.1:7897 pull --ff-only -q \
    && echo "✓ 已更新" || echo "⚠️ pull 失败（用本地现有源码继续）"
else
  git -c http.proxy=http://127.0.0.1:7897 clone --depth 1 \
    https://github.com/jub0t/Concat.git "$CONCAT_SRC" -q && echo "✓ 已克隆"
fi

echo "▶ 3/5 安装 pkg-config shim（ffmpeg-sys 构建需要；brew 被 sandbox 拦时的替代）"
mkdir -p "$CONCAT_SRC/tools"
cp "$SHIM_SRC" "$CONCAT_SRC/tools/pkg-config-shim.py"
chmod +x "$CONCAT_SRC/tools/pkg-config-shim.py"
# 校验：homebrew ffmpeg 的 .pc 必须在位（shim 的搜索路径）
if [ -f /opt/homebrew/opt/ffmpeg/lib/pkgconfig/libavcodec.pc ]; then
  echo "✓ homebrew ffmpeg .pc 在位"
else
  echo "⚠️ 未找到 /opt/homebrew/opt/ffmpeg/lib/pkgconfig/libavcodec.pc——先 brew install ffmpeg"
fi
if [ "${1:-}" != "--skip-build" ]; then
  echo "▶ 4/5 编译 concat-cli（release，约 1-3 分钟；首次拉依赖更久）"
  (cd "$CONCAT_SRC/src" && \
   HTTPS_PROXY=http://127.0.0.1:7897 https_proxy=http://127.0.0.1:7897 \
   HTTP_PROXY=http://127.0.0.1:7897 http_proxy=http://127.0.0.1:7897 \
   PKG_CONFIG="$CONCAT_SRC/tools/pkg-config-shim.py" \
   LIBCLANG_PATH=/Library/Developer/CommandLineTools/usr/lib \
   cargo build --release -p concat-cli)
  echo "✓ $CONCAT_SRC/src/target/release/concat-cli"
else
  echo "▶ 4/5 跳过编译（--skip-build）"
fi

echo "▶ 5/5 启动 serve（固定 token，nohup 守护）"
CONCAT_CLI="$CONCAT_SRC/src/target/release/concat-cli" bash "$HERE/concat_serve.sh" start

cat <<TIP

✅ Concat 链就绪。MCP 注册（~/.workbuddy/mcp.json 已由 setup 写入则跳过）：
  "concat": {
    "command": "/Users/apple/.workbuddy/binaries/python/envs/default/bin/python",
    "args": ["$HERE/concat_mcp.py"],
    "env": {"CONCAT_API_TOKEN": "$(cat "$TOKEN_FILE" 2>/dev/null || echo '<见 serve 启动输出>')"}
  }
用法：
  一次性构建  bash pipeline/render/build_concat_timeline.py --video X.mp4 --keeps keeps.json \\
                 --subtitles subs.json --project-dir <目录> --export out.mp4
  守护+Agent   bash pipeline/concat_serve.sh start   # 然后 MCP tool / JSON-RPC 均可
  GUI 互通     项目自动进 Concat.app 最近列表，打开即可手动调整
TIP
