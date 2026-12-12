#!/bin/bash
# 批量口播剪辑 · analysis 阶段驱动器
# 用法: bash run_batch.sh <视频文件夹或多个视频路径...> [输出根目录]
#   逐条视频跑 run_cut.sh 的 analysis 阶段（转录→飞书匹配→更正→分析→口癖剔除→静音预计算），
#   输出各视频工作区清单，供执行 Agent 介入（口误复核 + 断句决策），
#   之后逐条跑: RUN_STAGE=final bash run_cut.sh <video> <out_root>
# 输出根优先级：命令行最后一个参数（若是目录）> KOUBO_OUTPUT_ROOT > AIJIANKOBO_OUTPUT_ROOT
#   > $HOME/Desktop/剪口播输出
set -u
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

DEFAULT_ROOT="${KOUBO_OUTPUT_ROOT:-${AIJIANKOBO_OUTPUT_ROOT:-$HOME/Desktop/剪口播输出}}"
if [ $# -lt 1 ]; then
  echo "用法: bash run_batch.sh <视频文件夹或视频路径...> [输出根目录]"
  exit 1
fi

# 最后一个参数是目录 → 视为输出根；否则全部视为输入，输出根用默认/环境变量
if [ -d "${@: -1}" ]; then
  OUT_ROOT="${@: -1}"
  INPUTS=("${@:1:$#-1}")
else
  OUT_ROOT="$DEFAULT_ROOT"
  INPUTS=("$@")
fi

# 展开文件夹为视频列表
VIDEOS=()
for p in "${INPUTS[@]}"; do
  if [ -d "$p" ]; then
    while IFS= read -r f; do VIDEOS+=("$f"); done < <(find "$p" -maxdepth 1 -type f \( -iname "*.mp4" -o -iname "*.mov" -o -iname "*.m4v" \) | sort)
  elif [ -f "$p" ]; then
    VIDEOS+=("$p")
  else
    echo "⚠️ 跳过不存在的路径: $p"
  fi
done

if [ ${#VIDEOS[@]} -eq 0 ]; then
  echo "❌ 未找到任何视频（支持 mp4/mov/m4v）"
  exit 1
fi

echo "════ 批量口播剪辑 · 共 ${#VIDEOS[@]} 条 ════"
mkdir -p "$OUT_ROOT"

declare -a WORKSPACES=()
declare -a NAMES=()
FAIL=0
IDX=0
for V in "${VIDEOS[@]}"; do
  IDX=$((IDX+1))
  NAME="$(basename "$V")"; NAME="${NAME%.*}"
  echo ""
  echo "════ [$IDX/${#VIDEOS[@]}] $NAME ════"
  if RUN_STAGE=analysis bash "$SCRIPT_DIR/../run_cut.sh" "$V" "$OUT_ROOT"; then
    WS=$(find "$OUT_ROOT" -maxdepth 2 -type d -name "剪口播" -newer "$SCRIPT_DIR/run_batch.sh" 2>/dev/null | head -1)
    # run_cut.sh 的输出目录名含视频哈希+时间戳，直接按约定拼接：取该视频最新工作区
    WS=$(ls -dt "$OUT_ROOT"/*/"剪口播" 2>/dev/null | head -1)
    WORKSPACES+=("$WS")
    NAMES+=("$NAME")
    echo "✅ [$IDX] analysis 完成: $WS"
  else
    echo "❌ [$IDX] analysis 失败: $V"
    WORKSPACES+=("")
    NAMES+=("$NAME")
    FAIL=$((FAIL+1))
  fi
done

echo ""
echo "════ 批量 analysis 汇总（成功 $(( ${#VIDEOS[@]} - FAIL ))/${#VIDEOS[@]}）════"
for i in "${!NAMES[@]}"; do
  echo "  [${NAMES[$i]}] → ${WORKSPACES[$i]:-（失败）}"
done
echo ""
echo "▶ Agent 介入点（逐条）:"
echo "   1) 口误复核: 读 1_转录/feishu_script.json（文案）vs subtitles_words.json（识别稿），"
echo "      需整句剪删的把句子词下标并入 2_分析/speech_errors.json 的 delete_idx"
echo "   2) 断句决策: 基于文案标点+语义写 2_分析/字幕断句.json {\"lines\":[...]}"
echo "   3) 逐条跑后半段: RUN_STAGE=final bash run_cut.sh <视频> <输出根目录>"
