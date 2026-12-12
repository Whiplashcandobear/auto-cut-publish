#!/usr/bin/env bash
# 口播自动剪辑发布 · 新机器初始化
set -euo pipefail
cd "$(dirname "$0")"

echo "▶ 检查系统依赖"
for cmd in ffmpeg ffprobe node python3; do
  command -v "$cmd" >/dev/null || { echo "❌ 缺少 $cmd"; exit 1; }
done
echo "✓ ffmpeg / ffprobe / node / python3"

echo "▶ 创建 Python venv"
PY="${PYTHON:-python3}"
[ -d .venv ] || "$PY" -m venv .venv
./.venv/bin/pip install --quiet --upgrade pip
echo "▶ 安装 Python 依赖"
# PIP_INDEX_URL 可覆盖镜像源（如 https://pypi.tuna.tsinghua.edu.cn/simple）
./.venv/bin/pip install --quiet ${PIP_INDEX_URL:+--index-url "$PIP_INDEX_URL"} \
  pymediainfo imageio cryptography opencv-python-headless
# 发布层：视频号走内嵌的 social-auto-upload 精简链路（vendor/social-auto-upload）。
# 实测依赖闭包只有 patchright + loguru（qrcode 仅 login 扫码时用到）。
# 上游 sau_cli 会拉 numpy/cv2/playwright/yt-dlp 等 80+ 项——那是给另外 9 个平台用的，
# 我们只发视频号，不需要。
./.venv/bin/pip install --quiet ${PIP_INDEX_URL:+--index-url "$PIP_INDEX_URL"} \
  patchright loguru qrcode

echo "▶ 检查 Rust 工具链（编译 concat-cli 无头渲染器需要）"
if command -v cargo >/dev/null; then
  echo "✓ cargo 已安装：$(cargo --version)"
else
  echo "⚠️ 未找到 cargo——Concat 无头渲染（Phase 0）需要："
  echo "    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y"
  echo "    （剪映草稿路径不受影响，可暂不装）"
fi

echo "▶ 检查剪映专业版（草稿装库需要）"
if [ -d "/Applications/VideoFusion-macOS.app" ]; then
  echo "✓ 剪映专业版已安装"
else
  echo "⚠️ 未找到 /Applications/VideoFusion-macOS.app —— 草稿仍可生成（staging），装库需安装剪映"
fi

echo "▶ 配置密钥"
if [ ! -f .env ]; then
  cp .env.example .env
  echo "⚠️ 已生成 .env 模板——请填入 VOLCENGINE_API_KEY（转录必填）"
else
  echo "✓ .env 已存在"
fi

cat <<'TIP'

✅ 初始化完成。先跑一次环境自检（缺什么会直接给修复命令）：
   bash doctor.sh

完整前置条件与上手步骤：docs/SETUP.md

使用方法（交给执行 Agent，触发词：剪口播 / 批量剪辑）：
   RUN_STAGE=analysis bash pipeline/run_cut.sh <视频> <输出根目录>   # 机械分析
   … Agent 介入：口误复核 + 字幕断句.json …
   RUN_STAGE=final   bash pipeline/run_cut.sh <视频> <输出根目录>   # 字幕+草稿装库
   批量: bash pipeline/cut/run_batch.sh <文件夹> <输出根目录>
TIP
