#!/bin/bash
#
# 步骤 0-4 自动化流水线
# 用法: ./run_transcribe.sh <video.mp4> [base_output_dir] [--backend 参数]
#
# 转录后端（二选一，缺省自动判断）:
#   A. 火山引擎（需 VOLCENGINE_API_KEY）—— 引擎选项:
#        （无）/--auto  自适应探测已开通资源，在可用引擎间轮流分摊额度
#                       （候选：seedasr=2.0标准版 / v3-standard=1.0标准版 / flash=1.0极速版）
#        --seedasr      只用 2.0 标准版 volc.seedasr.auc（最新语音识别 2.0）
#        --v3-standard  只用 1.0 标准版 volc.bigasr.auc
#        --flash        只用 1.0 极速版 volc.bigasr.auc_turbo（一次直出、最快）
#   B. MediaKit ASR（无需 API key，通过 mediakit-cli 调用）—— 兜底通道
#        --mediakit     强制使用 MediaKit
#
# 自动判断: 未显式指定后端时，检测到 VOLCENGINE_API_KEY 则用火山引擎（auto 自适应）；
#          检测不到则用 MediaKit。两通道输出相同的 subtitles_words.json，下游脚本无需区分。
#
# 关键行为: 火山引擎会先探测你实际开通了哪个资源（1.0极速/1.0标准/2.0标准），
#          未开通的自动跳过、只选可用的；显式指定引擎未开通时自动回退到其他已开通引擎；
#          全部未开通才落 MediaKit 兜底。不再写死只用 1.0 资源。
#
# 输出: base_output_dir/1_转录/
#   ├── audio.mp3
#   ├── (火山) volcengine_v3_result.json  或  (MediaKit) asr_result.json
#   └── subtitles_words.json   ← 下游统一依赖
#

set -e

VIDEO_PATH="$1"
BASE_DIR="${2:-.}"
BACKEND=""     # 空 = 自动判断
ENGINE="auto"  # 火山引擎内部引擎（auto / flash / v3-standard / seedasr）

# 检测后端与引擎参数（任意位置）
for arg in "$@"; do
  case "$arg" in
    --mediakit)    BACKEND="mediakit" ;;
    --flash)       BACKEND="volcengine"; ENGINE="flash" ;;
    --seedasr)     BACKEND="volcengine"; ENGINE="seedasr" ;;
    --v3-standard) BACKEND="volcengine"; ENGINE="v3-standard" ;;
    --auto)        BACKEND="volcengine"; ENGINE="auto" ;;
  esac
done

if [ -z "$VIDEO_PATH" ]; then
  echo "用法: $0 <video.mp4> [base_output_dir] [--flash|--v3-standard|--mediakit]"
  exit 1
fi

if [ ! -f "$VIDEO_PATH" ]; then
  echo "❌ 视频文件不存在: $VIDEO_PATH"
  exit 1
fi

# 依赖预检
for cmd in ffmpeg node python3 curl; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "❌ 缺少依赖: $cmd"
    case "$cmd" in
      ffmpeg) echo "   macOS: brew install ffmpeg" ;;
      node)   echo "   macOS: brew install node" ;;
    esac
    exit 1
  fi
done

SKILL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
export PYTHONUTF8=1  # 让子进程 python 用 UTF-8，避免中文路径/日志在某些 locale 下乱码

# ── 火山引擎资源探测（复用 doctor.js 的鉴权层探测）────────────
# 探测已开通的火山引擎资源，按优先级输出引擎名数组到 AVAILABLE_ENGINES。
# 优先级：seedasr(2.0标准版,最新) → v3-standard(1.0标准版) → flash(1.0极速版)。
# 目的：不再写死 1.0 的两个资源，自动识别用户开通的是哪个（含 2.0）。
# （资源 id 由各 transcribe 脚本分支内硬编码，此处无需映射表。）
probe_volc_engines() {
  AVAILABLE_ENGINES=()
  local line
  line=$(node "$SKILL_DIR/scripts/doctor.js" --probe --json 2>/dev/null | grep '__DOCTOR_JSON__' | tail -1)
  [ -z "$line" ] && return 0
  AVAILABLE_ENGINES=($(node -e '
    const line = process.argv[1];
    const m = line.match(/__DOCTOR_JSON__\s+(.*)/);
    let d = {};
    try { d = JSON.parse(m ? m[1] : "{}"); } catch (e) {}
    const ok = v => v === "ok";
    const order = [["seedasr", "seed"], ["v3-standard", "std"], ["flash", "flash"]];
    const out = [];
    for (const [eng, field] of order) if (ok(d[field])) out.push(eng);
    console.log(out.join(" "));
  ' "$line"))
}
in_engines() { local e; for e in "${AVAILABLE_ENGINES[@]}"; do [ "$e" = "$1" ] && return 0; done; return 1; }

# ── 后端自动判断：有 key → 火山引擎；无 key → MediaKit ──────────
if [ -z "$BACKEND" ]; then
  SCRIPT_DIR="$(dirname "$0")"
  # shellcheck source=lib/has_api_key.sh
  source "$SCRIPT_DIR/lib/has_api_key.sh"
  if [ "$HAS_API_KEY" = "1" ]; then
    BACKEND="volcengine"
    echo "🔑 检测到 VOLCENGINE_API_KEY → 使用火山引擎（将自适应探测已开通的资源）"
  else
    BACKEND="mediakit"
    echo "🎧 未检测到 VOLCENGINE_API_KEY → 使用 MediaKit ASR 兜底通道"
  fi
fi

# ── 火山引擎引擎选择（含自适应）：只在已开通的资源里选 ──────────
# 未开通的资源自动跳过；全部未开通才落 MediaKit。
TOGGLE_STATE=""
if [ "$BACKEND" = "volcengine" ]; then
  probe_volc_engines
  if [ "${#AVAILABLE_ENGINES[@]}" -eq 0 ]; then
    echo "⚠️ API key 有效但 1.0极速 / 1.0标准 / 2.0标准 资源均未开通 → 改用 MediaKit 兜底通道"
    BACKEND="mediakit"
  else
    if [ "$ENGINE" = "auto" ]; then
      # auto：在已开通引擎间轮流，分摊各资源免费额度（如开通多个）
      STATE="$SKILL_DIR/.engine_toggle"
      LAST=$(cat "$STATE" 2>/dev/null || true)
      last_idx=-1
      for i in "${!AVAILABLE_ENGINES[@]}"; do
        if [ "${AVAILABLE_ENGINES[$i]}" = "$LAST" ]; then last_idx=$i; break; fi
      done
      pick_idx=$((last_idx + 1))
      [ "$pick_idx" -ge "${#AVAILABLE_ENGINES[@]}" ] && pick_idx=0
      ENGINE="${AVAILABLE_ENGINES[$pick_idx]}"
      TOGGLE_STATE="$STATE"
      echo "🔄 auto 自适应：已开通引擎 [${AVAILABLE_ENGINES[*]}]，本次用 $ENGINE"
    else
      # 显式指定引擎：未开通则自动回退到其他已开通引擎
      if ! in_engines "$ENGINE"; then
        echo "⚠️ 指定引擎 $ENGINE 资源未开通 → 自动改用已开通的 ${AVAILABLE_ENGINES[0]}"
        ENGINE="${AVAILABLE_ENGINES[0]}"
      else
        echo "✅ 使用指定引擎 $ENGINE（已开通）"
      fi
    fi
  fi
fi

TRANSCRIBE_DIR="$BASE_DIR/1_转录"
mkdir -p "$TRANSCRIBE_DIR"

# ── 步骤 1: 提取音频 ────────────────────────────────────
echo "📦 步骤1: 提取音频..."
# ffmpeg 的 stderr 不能丢（2026-11-03）：丢掉后失败只剩下一句无来由的退出，
# 而真正的原因（moov atom 缺失 / 磁盘满 / 编码器缺失）全在那里面。
AUDIO_ERR="$(mktemp -t koubo_ffmpeg)"
if ! ffmpeg -i "file:$VIDEO_PATH" -vn -acodec libmp3lame -y "$TRANSCRIBE_DIR/audio.mp3" 2>"$AUDIO_ERR"; then
  echo "❌ 提取音频失败：$VIDEO_PATH" >&2
  echo "   常见原因：源视频损坏/未下完（moov atom not found）、磁盘已满、路径不可读。" >&2
  echo "   ffmpeg 输出（末 8 行）：" >&2
  tail -8 "$AUDIO_ERR" | sed 's/^/     /' >&2
  rm -f "$AUDIO_ERR"
  exit 1
fi
rm -f "$AUDIO_ERR"
if [ ! -s "$TRANSCRIBE_DIR/audio.mp3" ]; then
  echo "❌ ffmpeg 返回成功但 audio.mp3 不存在或为空：$TRANSCRIBE_DIR/audio.mp3" >&2
  exit 1
fi
echo "✅ 音频已保存: $TRANSCRIBE_DIR/audio.mp3（$(du -h "$TRANSCRIBE_DIR/audio.mp3" | awk '{print $1}')）"

# ── 步骤 2+3: 转录 ─────────────────────────────────────
echo "🚀 步骤2+3: 转录（后端: $BACKEND）..."

case "$BACKEND" in
  mediakit)
    bash "$SKILL_DIR/scripts/transcribe_mediakit.sh" "$TRANSCRIBE_DIR/audio.mp3" "$TRANSCRIBE_DIR"
    ;;
  volcengine)
    case "$ENGINE" in
      flash)
        if ! bash "$SKILL_DIR/scripts/volcengine_flash_transcribe.sh" "$TRANSCRIBE_DIR/audio.mp3" "$TRANSCRIBE_DIR"; then
          echo "⚠️ 火山引擎转录失败（多为 key 无效 / 资源未开通）→ 自动切换 MediaKit 兜底通道"
          rm -f "$TRANSCRIBE_DIR/volcengine_v3_result.json"
          BACKEND="mediakit"
          bash "$SKILL_DIR/scripts/transcribe_mediakit.sh" "$TRANSCRIBE_DIR/audio.mp3" "$TRANSCRIBE_DIR"
        fi
        ;;
      seedasr)
        # 录音文件识别模型 2.0 标准版（volc.seedasr.auc）
        if ! bash "$SKILL_DIR/scripts/volcengine_v3_transcribe.sh" "$TRANSCRIBE_DIR/audio.mp3" "$TRANSCRIBE_DIR" "volc.seedasr.auc"; then
          echo "⚠️ 火山引擎 2.0 标准版转录失败 → 自动切换 MediaKit 兜底通道"
          rm -f "$TRANSCRIBE_DIR/volcengine_v3_result.json"
          BACKEND="mediakit"
          bash "$SKILL_DIR/scripts/transcribe_mediakit.sh" "$TRANSCRIBE_DIR/audio.mp3" "$TRANSCRIBE_DIR"
        fi
        ;;
      v3-standard)
        if ! bash "$SKILL_DIR/scripts/volcengine_v3_transcribe.sh" "$TRANSCRIBE_DIR/audio.mp3" "$TRANSCRIBE_DIR" "volc.bigasr.auc"; then
          echo "⚠️ 火山引擎 1.0 标准版转录失败（多为 key 无效 / 资源未开通）→ 自动切换 MediaKit 兜底通道"
          rm -f "$TRANSCRIBE_DIR/volcengine_v3_result.json"
          BACKEND="mediakit"
          bash "$SKILL_DIR/scripts/transcribe_mediakit.sh" "$TRANSCRIBE_DIR/audio.mp3" "$TRANSCRIBE_DIR"
        fi
        ;;
      *)
        echo "❌ 未知引擎: $ENGINE"
        exit 1
        ;;
    esac
    ;;
  *)
    echo "❌ 未知后端: $BACKEND"
    exit 1
    ;;
esac

echo "✅ 步骤2+3 完成"

# 仅在火山引擎成功且为 auto 轮换时才记录引擎状态；失败兜底到 MediaKit 时不切换
if [ "$BACKEND" = "volcengine" ]; then
  [ -n "$TOGGLE_STATE" ] && echo "$ENGINE" > "$TOGGLE_STATE"
fi

# ── 步骤 4: 生成字幕 ───────────────────────────────────
echo "📝 步骤4: 生成字幕..."
case "$BACKEND" in
  mediakit)
    node "$SKILL_DIR/scripts/mediakit_to_subtitles.js" \
      "$TRANSCRIBE_DIR/asr_result.json" \
      "$TRANSCRIBE_DIR"
    ;;
  volcengine)
    node "$SKILL_DIR/scripts/generate_subtitles.js" \
      "$TRANSCRIBE_DIR/volcengine_v3_result.json" \
      "" \
      "$TRANSCRIBE_DIR"
    ;;
esac

echo ""
echo "🎉 流水线完成！"
echo "   输出目录: $TRANSCRIBE_DIR"
ls -lh "$TRANSCRIBE_DIR"/*.mp3 "$TRANSCRIBE_DIR"/*.json 2>/dev/null | awk '{print "     "$9"  "$5}'
