#!/bin/bash
#
# MediaKit ASR 转录（无火山引擎 API key 时的兜底通道）
#
# 用法: bash transcribe_mediakit.sh <audio.mp3> <输出目录>
# 依赖: mediakit-cli（需在 PATH 中）
# 输出: <输出目录>/asr_result.json
#
# 说明：
#   - 调用 `mediakit-cli video asr-subtitles`（火山引擎 ASR，中文简体），
#     识别音轨语音并返回带时间戳的字幕片段。
#   - 该通道无需 VOLCENGINE_API_KEY，由 mediakit-cli 自身的鉴权环境完成。
#   - 随后需用 mediakit_to_subtitles.js 把结果转成下游依赖的 subtitles_words.json。
#

set -e

AUDIO="$1"
OUT_DIR="${2:-.}"

if [ -z "$AUDIO" ]; then
  echo "用法: $0 <audio.mp3> [输出目录]"
  exit 1
fi
if [ ! -f "$AUDIO" ]; then
  echo "❌ 音频文件不存在: $AUDIO"
  exit 1
fi
if ! command -v mediakit-cli >/dev/null 2>&1; then
  echo "❌ 缺少 mediakit-cli（本通道必需）。请安装后重试，或改用火山引擎 API key 通道。"
  exit 1
fi

mkdir -p "$OUT_DIR"

echo "🎙 提交 MediaKit ASR ..."
TASK_JSON="$(mediakit-cli video asr-subtitles \
  --audio-url "$AUDIO" \
  --language cmn-Hans-CN \
  --content-type speech \
  --enable-confidence=true 2>&1 || true)"

TASK_ID="$(printf '%s' "$TASK_JSON" | python3 -c "
import sys, json
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(1)
print(d.get('task_id', '') or '')" || true)"

if [ -z "$TASK_ID" ]; then
  echo "❌ MediaKit ASR 提交失败："
  echo "$TASK_JSON" | head -20
  exit 1
fi
echo "   task_id: $TASK_ID"

echo "⏳ 等待转录完成 ..."
mediakit-cli shared query-task --task-id "$TASK_ID" --poll-complete > "$OUT_DIR/asr_result.json"

echo "✅ MediaKit ASR 完成: $OUT_DIR/asr_result.json"
