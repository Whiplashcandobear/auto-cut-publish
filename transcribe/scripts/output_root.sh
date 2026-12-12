#!/bin/bash
# 输出根目录解析（优先级从高到低）：
#   1. 环境变量 AIJIANKOBO_OUTPUT_ROOT —— 必须是已存在的目录（例如当前 Agent 的工作目录）
#   2. 配置文件 $SKILL_DIR/输出配置 —— 第一行非注释、非空的内容 = 输出根目录（必须是已存在的目录）
#   3. 默认 $HOME/Desktop/output
#
# 用法: OUTPUT_ROOT="$(bash "$SKILL_DIR/scripts/output_root.sh")"
#   然后 BASE_DIR="$OUTPUT_ROOT/$(date +%Y-%m-%d_%H-%M)_$(basename 视频...)/剪口播"
#
# 想让输出目录"记住"你的选择：把绝对路径写进 $SKILL_DIR/输出配置（一行即可），
# 或在本会话里临时用环境变量覆盖：AIJIANKOBO_OUTPUT_ROOT=/path bash run_transcribe.sh ...
SKILL_DIR="$(cd "$(dirname "$0")/.." && pwd)"

if [ -n "$AIJIANKOBO_OUTPUT_ROOT" ] && [ -d "$AIJIANKOBO_OUTPUT_ROOT" ]; then
  echo "$AIJIANKOBO_OUTPUT_ROOT"
  exit 0
fi

CFG="$SKILL_DIR/输出配置"
if [ -f "$CFG" ]; then
  ROOT="$(grep -v '^\s*#' "$CFG" | grep -v '^\s*$' | head -1)"
  if [ -n "$ROOT" ] && [ -d "$ROOT" ]; then
    echo "$ROOT"
    exit 0
  fi
fi

echo "$HOME/Desktop/output"
