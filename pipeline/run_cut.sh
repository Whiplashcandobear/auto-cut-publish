#!/usr/bin/env bash
# 口播自动剪辑 · 粗剪驱动脚本（MVP）
# 串起 AI剪口播 skill 的「转录 → 分析 → 自动口癖剔除 → 合并选择」确定性步骤，
# 产出 review-ready 文件夹，留给人工网页审核 + 剪映/FCP 手动导出（半自动策略）。
#
# 用法:
#   SKILL_DIR=/path/to/transcribe bash run_cut.sh <视频路径> [输出根目录]
#
# 环境变量:
#   SKILL_DIR               skill 安装目录（默认：本脚本上一级的 transcribe）
#   KOUBO_OUTPUT_ROOT       输出根目录（默认 $HOME/Desktop/剪口播输出；改这里即改上层目录）
#   AIJIANKOBO_OUTPUT_ROOT  兼容旧名（无 KOUBO_OUTPUT_ROOT 时读取）
#   VOLCENGINE_API_KEY      火山引擎 key（也可放在 $SKILL_DIR/.env，脚本自动读取）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="${SKILL_DIR:-$SCRIPT_DIR/../transcribe}"
VIDEO_PATH="${1:-}"
# 输出根优先级：命令行第2参数 > KOUBO_OUTPUT_ROOT > AIJIANKOBO_OUTPUT_ROOT > ~/Desktop/剪口播输出
OUTPUT_ROOT="${2:-${KOUBO_OUTPUT_ROOT:-${AIJIANKOBO_OUTPUT_ROOT:-$HOME/Desktop/剪口播输出}}}"

if [ -z "$VIDEO_PATH" ]; then
  echo "用法: bash run_cut.sh <视频路径> [输出根目录]" >&2
  exit 1
fi

# ── 环境自检（2026-10-14 定版：新会话/新机器必跑，防「管线不存在」迷路）──
# 管线根 = 本脚本所在目录的上一级（skill 根），不依赖任何写死的绝对路径
PIPE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
echo "▶ 管线自检（管线根 = ${PIPE_ROOT}）:"
_OK=1
if [ ! -d "$SKILL_DIR" ]; then echo "  ✗ 子 skill 目录缺失: $SKILL_DIR"; _OK=0; fi
if [ ! -x "$PIPE_ROOT/.venv/bin/python" ]; then
  echo "  ✗ .venv 未建（依赖缺失）→ 运行: bash $PIPE_ROOT/setup.sh"; _OK=0
fi
if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  echo "  ✗ ffmpeg/ffprobe 未安装（转录与抽帧必需）"; _OK=0
fi
if [ -z "${VOLCENGINE_API_KEY:-}" ]; then
  if [ -f "$PIPE_ROOT/.env" ] && grep -q '^VOLCENGINE_API_KEY=' "$PIPE_ROOT/.env"; then
    echo "  ✓ 火山 key（$PIPE_ROOT/.env）"
  else
    echo "  ✗ 未找到 VOLCENGINE_API_KEY → 运行: cp .env.example .env 并填入 key"
    _OK=0
  fi
else
  echo "  ✓ 火山 key（环境变量）"
fi
if [ "$_OK" = "1" ]; then echo "  ✓ 全部就绪"; else echo "  ⚠ 以上缺项请先修复再跑（管线根永远是本 skill 目录，不是外接盘/记忆路径）"; fi

VIDEO_STEM="$(basename "$VIDEO_PATH" | sed 's/\.[^.]*$//')"
if [ ! -f "$VIDEO_PATH" ]; then
  # 源已被素材本地化剪走（move）：自动改用该视频工作区下的素材副本
  ALT="$(ls -dt "$OUTPUT_ROOT"/*_"$VIDEO_STEM"/素材/$(basename "$VIDEO_PATH") 2>/dev/null | head -1 || true)"
  if [ -n "$ALT" ] && [ -f "$ALT" ]; then
    echo "· 源路径不存在，改用素材副本: $ALT"
    VIDEO_PATH="$ALT"
  else
    echo "用法: bash run_cut.sh <视频路径> [输出根目录]（源文件不存在）" >&2
    exit 1
  fi
fi

# 源视频所在的原始文件夹（2026-11-19）：文案常常就放在视频旁边，
# 必须在「素材本地化」把视频剪走之前记下来，留给飞书匹配失败后的本地文案兜底。
VIDEO_ORIG_DIR="$(cd "$(dirname "$VIDEO_PATH")" 2>/dev/null && pwd -P || dirname "$VIDEO_PATH")"

# ── 工作区定位（2026-10-14 定版）：每条视频一个上层目录 $OUTPUT_ROOT/<时间戳>_<视频名>/
#    素材、转录、分析、草稿配置全部收在该目录下，好找、好迁移、好清理 ──
#    final 阶段复用该视频最新工作区（analysis 产出 + Agent 编辑都在那里）
#    publish 阶段同样复用（2026-10-15）：只做发布，不重跑转录/剪辑/渲染
if [ "${RUN_STAGE:-full}" = "final" ] || [ "${RUN_STAGE:-full}" = "publish" ]; then
  # 显式指定工作区（2026-10-29，M4 回灌用）：同名视频可能有多条工作区，
  #   ls -dt 只取最新，可能与「审核链接对应的那一条」不是同一个 → 必须能钉死。
  if [ -n "${WORKSPACE_OVERRIDE:-}" ] && [ -d "${WORKSPACE_OVERRIDE}/剪口播" ]; then
    WORKSPACE="$WORKSPACE_OVERRIDE"
    echo "▶ ${RUN_STAGE} 阶段：使用指定工作区 = $WORKSPACE"
  else
    EXISTING="$(ls -dt "$OUTPUT_ROOT"/*_"$VIDEO_STEM" 2>/dev/null | head -1 || true)"
    if [ -n "$EXISTING" ] && [ -d "$EXISTING/剪口播" ]; then
      WORKSPACE="$EXISTING"
      echo "▶ ${RUN_STAGE} 阶段：复用已有工作区 = $WORKSPACE"
    else
      echo "❌ ${RUN_STAGE} 阶段未找到已有工作区（先跑 RUN_STAGE=analysis）" >&2
      exit 1
    fi
  fi
else
  WORKSPACE="$OUTPUT_ROOT/$(date +%Y-%m-%d_%H-%M)_$VIDEO_STEM"
fi

# ── 阶段控制：RUN_STAGE=publish 只做发布，不重跑任何剪辑/渲染（2026-10-15 接全链路）──
# 必须放在素材本地化之前：发布阶段不需要重新搬视频，只用 4_发布包/ 里的交付成片。
# 前置：4_发布包/ 里已有交付成片（finalize_concat.py 产出的 *_4K.mp4 + 封面.jpg）
if [ "${RUN_STAGE:-full}" = "publish" ]; then
  echo "▶ publish 阶段：成片分发三平台存草稿"
  if [ -f "$SCRIPT_DIR/state.js" ]; then
    node "$SCRIPT_DIR/state.js" "$WORKSPACE" set stage=published >/dev/null 2>&1 || true
  fi
  bash "$SCRIPT_DIR/publish/run_publish_all.sh" "$WORKSPACE/剪口播" \
      --platform "${PUBLISH_PLATFORM:-all}" \
      ${PUBLISH_NOW:+--publish} \
      ${PUBLISH_XHS_MODE:+--xhs-mode "$PUBLISH_XHS_MODE"} \
      ${PUBLISH_ACCOUNT:+--account "$PUBLISH_ACCOUNT"}
  exit $?
fi

# ── 素材本地化（2026-10-14 更新：素材放每条视频自己的工作区子目录 素材/，不再共用输出根素材）──
# 原因：① 微信容器等路径受 macOS TCC 权限保护，剪映无权访问会报「链接媒体」；
#       ② 微信同文件夹常有同名压缩版（_raw 与无后缀两份），剪映自动匹配易选错；
#       ③ 原文件可能被微信清理/移动，副本与位置无关，草稿永远可打开；
#       ④ 素材随视频工作区走：一条视频的全部产物（素材+转录+分析+草稿）在一个目录，好找好迁移。
# 默认 move（剪切，同一卷内 rename 秒完成、不占额外空间；微信原路径文件会被移走）。
# 想保留原位置文件可用 LOCALIZE_MODE=copy；LOCALIZE_SOURCE=0 关闭（不推荐）。
if [ "${LOCALIZE_SOURCE:-1}" = "1" ]; then
  MATERIAL_DIR="$WORKSPACE/素材"
  mkdir -p "$MATERIAL_DIR"
  LOCAL_VIDEO="$MATERIAL_DIR/$(basename "$VIDEO_PATH")"
  if [ ! -f "$LOCAL_VIDEO" ]; then
    if [ "${LOCALIZE_MODE:-move}" = "move" ] && [ -f "$VIDEO_PATH" ]; then
      echo "▶ 素材本地化：剪切源视频到 ${LOCAL_VIDEO}（原路径文件将被移走，省一份空间）..."
      mv "$VIDEO_PATH" "$LOCAL_VIDEO" 2>/dev/null || {
        echo "· 直接移动失败，改用复制+清理..."
        cp -p "$VIDEO_PATH" "$LOCAL_VIDEO" && rm -f "$VIDEO_PATH"
      }
    else
      echo "▶ 素材本地化：复制源视频到 $LOCAL_VIDEO ..."
      cp -p "$VIDEO_PATH" "$LOCAL_VIDEO"
    fi
  else
    echo "· 素材副本已存在，复用: $LOCAL_VIDEO"
  fi
  VIDEO_PATH="$LOCAL_VIDEO"
  echo "· 草稿将引用素材副本: $VIDEO_PATH"
fi

BASE_DIR="$WORKSPACE/剪口播"
mkdir -p "$BASE_DIR/1_转录" "$BASE_DIR/2_分析" "$BASE_DIR/3_审核"

echo "▶ SKILL_DIR = $SKILL_DIR"
echo "▶ 输出目录 = $BASE_DIR"

# 步骤 1-4: 转录（已存在 subtitles_words.json 则跳过）
if [ ! -f "$BASE_DIR/1_转录/subtitles_words.json" ]; then
  echo "▶ 转录中（火山引擎 / MediaKit 自动选择）..."
  bash "$SKILL_DIR/scripts/run_transcribe.sh" "$VIDEO_PATH" "$BASE_DIR"
else
  echo "· 检测到已有 subtitles_words.json，跳过转录"
fi

# 步骤 5.0: 匹配文案逐字稿（三级来源，2026-11-19 定版）
#   ① 飞书多维表格（唯一真相源）：用 ASR 识别稿匹配选题记录 → 取用户写的「文案」
#   ② 飞书没拿到 → 本地文件夹兜底：视频所在文件夹 / 当前目录里的 .md/.txt/.docx（cut/match_local_script.js）
#   ③ 本地也没有 → 才降级 ASR-only（下游只能用识别稿判断口误/重说）
#   识别稿只用于匹配 + 供 Agent 对比；文案是唯一文本源，本步【不改写】识别稿。
if [ "${ASR_ONLY:-0}" = "1" ]; then
  echo "⚠️ ASR_ONLY=1：主动跳过飞书匹配 + 本地文案兜底 —— 下游只能用识别稿判断口误/重说，"
  echo "   漏剪率会明显上升（2026-11-02 实测：这条漏了两处重说）。确认是故意为之。"
  node "$SCRIPT_DIR/state.js" "$WORKSPACE" set feishu.mode=asr-only feishu.ok=false >/dev/null 2>&1 || true
else
  echo "▶ ① 匹配飞书记录并解析精确逐字稿..."
  # 2026-11-03：这里原来是 `node ... || echo "未匹配（跳过）"`，但匹配脚本所有失败路径
  # 都 exit 0，所以那行永远不会触发 —— 「没拿到文案」和「拿到了」在管线眼里一模一样。
  # 现在按退出码区分并显式告警：
  #   0=拿到 · 1=未匹配/文案为空 · 2=lark-cli 不可用 · 3=读飞书出错
  set +e
  node "$SCRIPT_DIR/feishu/match_feishu_script.js" "$BASE_DIR"
  FEISHU_RC=$?
  set -e
  case "$FEISHU_RC" in
    0) echo "✅ 飞书文案已就位：$BASE_DIR/1_转录/feishu_script.json" ;;
    1) echo "· 飞书没拿到文案（未匹配到选题 / 文案字段为空）" ;;
    2) echo "· 飞书 CLI（lark-cli）不可用" ;;
    *) echo "· 读飞书出错（退出码 ${FEISHU_RC}；匹配脚本已自动重试 3 次）" ;;
  esac

  # ② 本地文案兜底（2026-11-19）：文案其实常常就躺在视频旁边的文件夹里，
  #    飞书一失败就降级 ASR-only 会白扔掉一份现成正字。这里先用识别稿去本地找。
  if [ ! -f "$BASE_DIR/1_转录/feishu_script.json" ]; then
    echo "▶ ② 飞书没拿到文案 → 到本地文件夹找文案逐字稿..."
    LOCAL_SCRIPT_ARGS=(--max-depth "${LOCAL_SCRIPT_MAX_DEPTH:-2}")
    [ -n "${VIDEO_ORIG_DIR:-}" ] && LOCAL_SCRIPT_ARGS+=(--dir "$VIDEO_ORIG_DIR")
    # 当前目录默认也搜（用户说的「本地当前文件夹」）；大型目录/误扫时可用 LOCAL_SCRIPT_SEARCH_CWD=0 关掉
    if [ "${LOCAL_SCRIPT_SEARCH_CWD:-1}" = "1" ] && [ -d "${PWD:-}" ]; then
      LOCAL_SCRIPT_ARGS+=(--dir "$PWD")
    fi
    [ -n "${LOCAL_SCRIPT:-}" ] && LOCAL_SCRIPT_ARGS+=(--file "$LOCAL_SCRIPT")
    set +e
    node "$SCRIPT_DIR/cut/match_local_script.js" "$BASE_DIR" "${LOCAL_SCRIPT_ARGS[@]}"
    set -e
  fi

  # ③ 判定最终文本源：飞书 / 本地 / ASR-only
  if [ -f "$BASE_DIR/1_转录/feishu_script.json" ]; then
    LOCAL_SRC=$(LOCAL_JSON="$BASE_DIR/1_转录/feishu_script.json" /usr/bin/python3 -c '
import json,os,sys
try: d=json.load(open(os.environ["LOCAL_JSON"],encoding="utf-8"))
except Exception: print(""); sys.exit(0)
print(d.get("source") or "feishu")' 2>/dev/null || true)
    if [ "$LOCAL_SRC" = "local" ]; then
      echo "✅ 文案已就位（本地文案兜底）：$BASE_DIR/1_转录/feishu_script.json"
      node "$SCRIPT_DIR/state.js" "$WORKSPACE" set feishu.mode=local-script feishu.ok=true feishu.local=true >/dev/null 2>&1 || true

      # ③ 把本地找到的这篇补录回飞书表（2026-11-20）：下次直接从表格匹配，不再靠本地兜底。
      #    补录成功会自动重新绑定该记录 → 下游拿到 record_id（能回写「已剪辑」、读封面两列）。
      #    关掉用 FEISHU_IMPORT_LOCAL=0；门坎默认 0.6（低置信度不往选题库里写）。
      if [ "${FEISHU_IMPORT_LOCAL:-1}" = "1" ]; then
        echo "▶ ③ 把本地文案补录进飞书表格..."
        set +e
        node "$SCRIPT_DIR/feishu/import_local_script.js" "$BASE_DIR"
        IMPORT_RC=$?
        set -e
        if [ "$IMPORT_RC" != "0" ]; then
          echo "· 补录未完成（不阻塞，本条继续用本地文案；修好飞书后可用 --force 重跑补录）"
        elif [ -f "$BASE_DIR/1_转录/feishu_script.json" ]; then
          HAS_REC=$(FEISHU_JSON="$BASE_DIR/1_转录/feishu_script.json" /usr/bin/python3 -c '
import json,os
try: d=json.load(open(os.environ["FEISHU_JSON"],encoding="utf-8"))
except Exception: print("0"); raise SystemExit
print("1" if d.get("record_id") else "0")' 2>/dev/null || echo 0)
          [ "$HAS_REC" = "1" ] && node "$SCRIPT_DIR/state.js" "$WORKSPACE" set feishu.imported=true >/dev/null 2>&1 || true
        fi
      else
        echo "· FEISHU_IMPORT_LOCAL=0：跳过本地文案补录（下次仍可能走本地兜底）"
      fi
    else
      node "$SCRIPT_DIR/state.js" "$WORKSPACE" set feishu.mode=script feishu.ok=true feishu.local=false >/dev/null 2>&1 || true
    fi
  else
    # 飞书 + 本地都没拿到 → 才降级。按飞书失败原因给出对应修复指引。
    echo ""
    case "$FEISHU_RC" in
      1) echo "⚠️⚠️  本条没拿到文案逐字稿：飞书没匹配到选题（或文案字段为空），本地也没找到。" ;;
      2) echo "❌ 飞书 CLI（lark-cli）不可用，本地也没找到文案 —— 本条只能走 ASR-only。"
         echo "   修复：lark-cli auth login --recommend；修好后重跑本步骤即可补上文案。" ;;
      *) echo "❌ 读飞书出错（退出码 ${FEISHU_RC}）+ 本地没找到文案 —— 本条只能走 ASR-only。"
         echo "   这是【读表故障】，不是「文案没写进表格」；修好登录后用 --force 重跑匹配。" ;;
    esac
    echo "     下游只能用识别稿判断口误和重说。注意：「我跟你讲→我跟你说」这类"
    echo "     不完全相同的重说，精确匹配永远抓不到，漏剪风险明显上升。"
    echo "     补文案的两条路：① 写进飞书多维表格；② 把 .md/.txt/.docx 放到视频旁边，"
    echo "     或用 LOCAL_SCRIPT=<文案路径> / LOCAL_SCRIPT_DIR=<目录> 指定后重跑。"
    if [ "$FEISHU_RC" != "0" ] && [ "$FEISHU_RC" != "1" ] && [ "$FEISHU_RC" != "2" ]; then
      node "$SCRIPT_DIR/state.js" "$WORKSPACE" set feishu.mode=asr-only feishu.ok=false feishu.read_error=true >/dev/null 2>&1 || true
    else
      node "$SCRIPT_DIR/state.js" "$WORKSPACE" set feishu.mode=asr-only feishu.ok=false >/dev/null 2>&1 || true
    fi
  fi

  # 文案差异清单（2026-11-03）：识别稿里「文案中不存在」的片段 = 重说/口误的硬信号。
  # 产 2_分析/文案差异.json，Agent 必须逐条判定删/留（见 references/boundary.md）。
  if [ -f "$BASE_DIR/1_转录/feishu_script.json" ]; then
    node "$SCRIPT_DIR/cut/diff_script_asr.js" "$BASE_DIR" || echo "· ⚠️ 文案差异清单生成失败（不阻塞，但语义决策请手动比对文案）"
  fi
fi

# 步骤 5.0b: 由精确逐字稿生成词级更正映射（字幕基于精确逐字稿，时间戳不变）
#   仅在 5.0 成功解析出 feishu_script.json 时生效；生成 script_corrections.json，
#   导出字幕时由 review_server.js 自动合并（手动更正优先于自动）。无文案则跳过。
if [ -f "$BASE_DIR/1_转录/feishu_script.json" ]; then
  echo "▶ 生成精确逐字稿 → 词级更正映射..."
  node "$SCRIPT_DIR/cut/build_script_corrections.js" "$BASE_DIR" || echo "· 更正映射生成跳过"
else
  # 2026-11-11：ASR-only 的纠错第一段（机械化）以前从没被自动跑过——正文里写了要跑
  # term_audit.py，但一直靠人工记得。这里补上：按背景资料 misreads 把 IP 名/术语这类
  # 高频误识别先清掉，剩下的同音错字交给 Agent 在语义决策里按语义补（先修字、再断句）。
  echo "· 无精确逐字稿：按背景资料 misreads 做机械术语纠错（ASR-only 第一段）"
  BG_REF=""
  for _bg in "$PIPE_ROOT"/背景资料/*.md; do
    if [ -f "$_bg" ]; then BG_REF="$_bg"; break; fi
  done
  if [ -n "$BG_REF" ]; then
    python3 "$SCRIPT_DIR/cut/term_audit.py" "$BASE_DIR" "$BG_REF" --apply \
      || echo "· 术语纠错跳过（不阻塞；Agent 语义决策里仍要补错别字）"
  else
    echo "· 没找到背景资料，跳过术语纠错"
  fi
  echo "· 其余同音错字留给 Agent：先修错别字，再写字幕断句"
fi

# ── RUN_STAGE=final 时跳过全部分析步（analysis 阶段已跑过 + Agent 已介入编辑），直接进 5.7/5.8 ──
if [ "${RUN_STAGE:-full}" != "final" ]; then

# 步骤 5.1: 生成分析文件
echo "▶ 生成分析文件..."
node "$SKILL_DIR/scripts/gen_analysis.js" \
  "$BASE_DIR/1_转录/subtitles_words.json" \
  "$BASE_DIR/2_分析"

# 步骤 5.3: AI 整句口误判定
#   默认【关闭】——按架构定版，整句删判由执行 Skill 的 Agent 在环完成（复核 delete_idx / 自行判定）。
#   本 API 版（Agnes）仅为无人值守场景的替身，实测有误删风险，需显式 RUN_LLM_JUDGE=1 才启用。
if [ "${RUN_LLM_JUDGE:-0}" = "1" ]; then
  if [ ! -f "$BASE_DIR/2_分析/speech_errors.json" ]; then
    printf '{"delete_sentences":[],"delete_idx":[]}' > "$BASE_DIR/2_分析/speech_errors.json"
  fi
  echo "▶ AI 整句口误判定（Agnes，显式启用）..."
  node "$SCRIPT_DIR/cut/llm_judge_sentences.js" \
    "$BASE_DIR/2_分析/sentence_map.json" \
    "$BASE_DIR/1_转录/subtitles_words.json" \
    "$BASE_DIR/2_分析/speech_errors.json" || echo "· AI 整句判定跳过"
else
  [ -f "$BASE_DIR/2_分析/speech_errors.json" ] || printf '{"delete_sentences":[],"delete_idx":[]}' > "$BASE_DIR/2_分析/speech_errors.json"
  echo "· 整句口误判定: 跳过 API（默认 Agent 在环判定；无人值守可 RUN_LLM_JUDGE=1 启用）"
fi

# 步骤 5.4: 脚本自动剔除词级口癖（就地修改 speech_errors.json）
echo "▶ 自动剔除词级口癖..."
node "$SKILL_DIR/scripts/auto_filler.js" \
  "$BASE_DIR/2_分析/sentence_map.json" \
  "$BASE_DIR/1_转录/subtitles_words.json" \
  "$BASE_DIR/2_分析/speech_errors.json"

# 步骤 5.6: 合并到 auto_selected（第4参数=words 文件：只保留旧气口，删除词可回退）
echo "▶ 合并选择..."
node "$SKILL_DIR/scripts/merge_selections.js" \
  "$BASE_DIR/2_分析/sentence_map.json" \
  "$BASE_DIR/2_分析/speech_errors.json" \
  "$BASE_DIR/2_分析/auto_selected.json" \
  "$BASE_DIR/1_转录/subtitles_words.json"

echo ""
echo "✅ 粗剪准备完成（确定性部分）: $BASE_DIR"
echo "   含: 转录稿 / 飞书精确逐字稿匹配 / 词级更正 / 口癖预剔除 / auto_selected.json"
echo ""

# 步骤 5.65: 预计算审核数据 + 静音段（模式A 同款质量来源：自适应阈值 silencedetect
#           + 能量回收 refine_boundaries + ASR 字边界钳位）—— 5.7 的 computeFinalKeeps 依赖它
echo "▶ 预计算静音段/审核数据（generate_review）..."
node "$SKILL_DIR/scripts/generate_review.js" \
  "$BASE_DIR/1_转录/subtitles_words.json" \
  "$BASE_DIR/2_分析/auto_selected.json" \
  "$BASE_DIR/1_转录/audio.mp3" \
  "$BASE_DIR/3_审核" || echo "· generate_review 跳过（缺静音信息时保留段内部气口不切）"

fi  # end RUN_STAGE!=final（跳过分析步）

# ── 状态文件（2026-11-02）：每个工作区落一份 state.json，各阶段读写 ──
# 以前判断"做到哪一步"靠 ls -dt 猜最新工作区 + 看文件在不在，同名视频多条工作区时
# 猜错过（所以才有了 WORKSPACE_OVERRIDE）。现在有了它：断点续跑有依据、幂等重跑能判断。
STATE_JS="$SCRIPT_DIR/state.js"
write_state() { [ -f "$STATE_JS" ] && node "$STATE_JS" "$WORKSPACE" "$@" >/dev/null 2>&1 || true; }
if [ ! -f "$WORKSPACE/state.json" ]; then
  write_state init --video "$VIDEO_PATH"
fi

# ── 阶段控制：RUN_STAGE=analysis 时到此为止（批量模式下 Agent 介入做断句决策/口误复核，再跑 full 段）──
if [ "${RUN_STAGE:-full}" = "analysis" ]; then
  write_state set stage=analysis
  echo ""
  echo "✅ analysis 阶段完成（转录→飞书匹配→更正→分析→口癖剔除→静音预计算）: $BASE_DIR"
  echo "   Agent 介入点：①复核/补充整句口误判定 ②写 2_分析/字幕断句.json（断句决策）"
  echo "   之后跑后半段: RUN_STAGE=final bash $SCRIPT_DIR/run_cut.sh \"$VIDEO_PATH\" \"$(dirname "$(dirname "$BASE_DIR")")\""
  exit 0
fi

# 步骤 5.7: 最终字幕导出（skill 端职责：已校正 + 按句词界断行 + 成片时间线）
#   删除区间自动从 auto_selected.json + speech_errors.delete_idx 推导（与草稿生成端同源）
#
# KEEPS_OVERRIDE=1（2026-10-29，M4 手机审核回灌）：keeps 已由审核页定稿并写入
#   subtitles_final.json。此时**不能**再从 auto_selected 重算（会把用户的修改全部覆盖），
#   也**不能**再跑 review_boundaries（它会二次挪动用户手调过的边界）。
#   只做一件事：按定稿 keeps 重排字幕时间轴。
if [ "${KEEPS_OVERRIDE:-0}" = "1" ]; then
  if [ ! -f "$BASE_DIR/3_审核/subtitles_final.json" ]; then
    echo "❌ KEEPS_OVERRIDE=1 但缺少 3_审核/subtitles_final.json（回灌应先把 keeps 写入）" >&2
    exit 1
  fi
  echo "▶ [回灌] 按审核定稿 keeps 重排字幕时间轴（跳过重算与边界复审）..."
  node "$SCRIPT_DIR/../transcribe/scripts/export_final_subtitles.js" \
    "$BASE_DIR" --video "$VIDEO_PATH" --dev-min-len "${DEV_MIN_LEN:-8}" --keeps-override \
    || { echo "❌ [回灌] 字幕时间轴重排失败" >&2; exit 1; }
else
echo "▶ 导出最终字幕（精确逐字稿校正 + 按句断行 + computeFinalKeeps 时间线）..."
node "$SCRIPT_DIR/../transcribe/scripts/export_final_subtitles.js" \
  "$BASE_DIR" --video "$VIDEO_PATH" --dev-min-len "${DEV_MIN_LEN:-8}" \
  || echo "· 最终字幕导出跳过（草稿端将退回词级启发式）"

# 步骤 5.75: 边界自动审查（2026-10-18 定版）
# ASR词级时间戳不准，直接用它做切点会切在语音中间或留尾音。
# 本步对每个keep边界±0.2s做RMS能量分析，自动找语音开始/结束转折点。
if [ -f "$BASE_DIR/3_审核/subtitles_final.json" ]; then
  echo "▶ 边界自动审查（RMS能量分析找语音转折点）..."
  python3 "$SCRIPT_DIR/cut/review_boundaries.py" \
    "$BASE_DIR/3_审核/subtitles_final.json" "$VIDEO_PATH" \
    || echo "· 边界审查跳过"
  # 步骤 5.76: 用修正后的 keeps 重算字幕时间轴（2026-10-23）
  # review_boundaries 会修正 keeps 并写回 subtitles_final.json；cues 若仍用未修正
  # keeps 计算，字幕与草稿音频段基准不一致（实测晚 0.12s）。重跑 export 时
  # --keeps-override 直接从 JSON 读修正后 keeps 重映射 cues。
  if [ -f "$BASE_DIR/3_审核/subtitles_final.json" ]; then
    echo "▶ 用修正后 keeps 重算字幕时间轴..."
    node "$SCRIPT_DIR/../transcribe/scripts/export_final_subtitles.js" \
      "$BASE_DIR" --video "$VIDEO_PATH" --dev-min-len "${DEV_MIN_LEN:-8}" --keeps-override \
      || echo "· 字幕时间轴重算跳过"
  fi
fi
fi  # end KEEPS_OVERRIDE

# 步骤 5.8: 渲染层二选一（2026-10-15 定版；2026-10-23 支持 .env 配默认）
#   RENDER=concat  : 美颜 → Concat 时间线（粗剪+字幕+音频链+BGM）→ 封面编辑项目
#                    → 用户在 Concat GUI 手改 → finalize_concat.py 出交付包（4K）
#   RENDER=jianying: 剪映草稿路径（行为与历史版本一致）
#   默认值解析优先级：环境变量 RENDER > .env 的 RENDER 配置 > concat
#   .env 里写 RENDER=jianying 即「默认剪映」、RENDER=concat 即「默认 Concat」；
#   临时切换仍可用 RENDER=xxx bash run_cut.sh ...
RENDER="${RENDER:-}"
if [ -z "$RENDER" ] && [ -f "$SCRIPT_DIR/../.env" ]; then
  RENDER="$(grep -E '^[[:space:]]*RENDER=' "$SCRIPT_DIR/../.env" 2>/dev/null | tail -1 | sed -e 's/^[[:space:]]*RENDER=//' -e 's/[[:space:]]*$//' -e 's/^["'"'"']//' -e 's/["'"'"']$//' | tr -d '\r' || true)"
fi
# 兜底 = jianying（2026-11-02 统一）：.env 丢失/新机器 clone 时不该悄悄换到另一条渲染链。
# 路径 B（Concat 全自动）的调用方必须显式传 RENDER=concat，见 apply_review.js。
RENDER="${RENDER:-jianying}"
PY_BIN="${PYTHON_BIN:-$SCRIPT_DIR/../.venv/bin/python}"
if [ ! -x "$PY_BIN" ]; then
  # worktree 等无 .venv 的环境回退到共享隔离 venv（含 cv2/pymediainfo）
  PY_BIN="/Users/apple/.workbuddy/binaries/python/envs/default/bin/python"
fi
# 项目命名（2026-10-16 定版）：优先飞书选题标题（feishu_script.json 的 title，匹配到且非空时），
#   标题做非法字符清理（/\\:*?"<>|、换行→空格）并截断到 30 字；无匹配/空标题回退 <视频名>
#   纯标题 TITLE_BASE（不带类型前缀）→ Concat 成片项目「成片_<标题>」、封面项目「封面_<标题>」
#   （前缀一眼区分；GUI 最近列表相邻配对）；剪映草稿名直接用标题「<标题>」（不再追加 _自动粗剪，导出到 ~/Movies/<标题>/）。
#   外部 DRAFT_NAME 注入（自定义草稿名）时成片名保持原样、封面名追加 _封面 兜底。
FILM_NAME="${DRAFT_NAME:-}"
TITLE_BASE=""
if [ -z "${FILM_NAME}" ] && [ -f "$BASE_DIR/1_转录/feishu_script.json" ]; then
  FS_TITLE=$(FS_JSON_PATH="$BASE_DIR/1_转录/feishu_script.json" /usr/bin/python3 -c '
import json, os, re
p = os.environ.get("FS_JSON_PATH", "")
try:
    d = json.load(open(p, encoding="utf-8"))
    t = (d.get("title") or "").strip()
    if d.get("matched") and t:
        t = re.sub(r"[/\\\\:*?\"<>|\n\r\t]+", " ", t).strip()[:30]
        print(t)
except Exception:
    pass
')
  [ -n "${FS_TITLE:-}" ] && TITLE_BASE="${FS_TITLE}"
fi
# 2026-10-30 补充来源：回灌链路（手机审核）通常没有 feishu_script.json，
# 但标题一定在 3_审核/cover_meta.json（审核页封面标题）——文件名不该退回纯数字 ID。
if [ -z "${TITLE_BASE}" ] && [ -f "$BASE_DIR/3_审核/cover_meta.json" ]; then
  CM_TITLE=$(CM_JSON_PATH="$BASE_DIR/3_审核/cover_meta.json" /usr/bin/python3 -c '
import json, os, re
p = os.environ.get("CM_JSON_PATH", "")
try:
    d = json.load(open(p, encoding="utf-8"))
    t = (d.get("title") or "").strip()
    if t:
        t = re.sub("[\x2f\x5c\x3a\x2a\x3f\x22\x3c\x3e\x7c\s]+", " ", t).strip()[:30]
        print(t)
except Exception:
    pass
')
  [ -n "${CM_TITLE:-}" ] && TITLE_BASE="${CM_TITLE}" && echo "· 成片命名取封面标题：${TITLE_BASE}"
fi
TITLE_BASE="${TITLE_BASE:-$(basename "$VIDEO_PATH" | sed 's/\.[^.]*$//')}"
if [ -n "${FILM_NAME}" ]; then
  COVER_NAME="${FILM_NAME}_封面"          # 外部自定义草稿名：成片原样，封面追加 _封面
else
  FILM_NAME="成片_${TITLE_BASE}"          # Concat 成片项目（GUI 最近列表前缀可辨）
  COVER_NAME="封面_${TITLE_BASE}"         # Concat 封面编辑项目
fi
# 剪映草稿名 = 纯标题（不加 _自动粗剪 后缀，导出成片文件夹 = ~/Movies/<标题>/）
DRAFT_NAME="${DRAFT_NAME:-${TITLE_BASE}}"

# 状态落盘：标题与渲染链确定后立刻记下（后续阶段/回灌都靠它认工作区）
write_state set "title=$TITLE_BASE" "render=$RENDER" "stage=final"

if [ "$RENDER" = "concat" ]; then
  # ── Concat 路径 ──────────────────────────────────────────────
  # Concat 源码默认 ~/project/Concat（环境自适应；GreatWall 旧路径已废弃）
  CONCAT_SRC="${CONCAT_SRC:-$HOME/project/Concat}"
  export CONCAT_SRC

  # 5.8a-0 确保 Concat.app GUI 退出（重建前防旧状态覆盖，2026-10-16 实测）
  # 实测教训：GUI 开着旧项目时，内存中的旧状态会在保存时写回磁盘，覆盖
  # headless 重建的新项目（「有的人困在忙不完的工作里头」字幕就是这么被
  # 旧版 25 条状态"还原"掉的）。对齐剪映草稿"装库前退剪映"的既有模式。
  # 只匹配 /Applications/Concat.app（不会误杀 concat-cli serve）。
  ensure_concat_gui_exited() {
    local gui_match="^/Applications/Concat.app/Contents/MacOS/concat"
    if ! pgrep -f "$gui_match" >/dev/null 2>&1; then
      echo "· Concat.app 未运行，无需退出"
      return 0
    fi
    echo "▶ 检测到 Concat.app 运行中，先退出（避免旧项目状态覆盖重建结果）..."
    osascript -e 'tell application id "app.concat.editor" to quit' >/dev/null 2>&1 \
      || osascript -e 'tell application "Concat" to quit' >/dev/null 2>&1
    local waited=0
    while [ "$waited" -lt 8 ] && pgrep -f "$gui_match" >/dev/null 2>&1; do
      sleep 1
      waited=$((waited + 1))
    done
    if pgrep -f "$gui_match" >/dev/null 2>&1; then
      echo "· Concat.app 未能优雅退出（可能弹保存框），强制结束..."
      pkill -9 -f "$gui_match" >/dev/null 2>&1
      sleep 1
    fi
    if pgrep -f "$gui_match" >/dev/null 2>&1; then
      echo "❌ Concat.app 无法退出，重建结果可能被旧状态覆盖，终止本次构建" >&2
      return 1
    fi
    echo "· Concat.app 已退出"
    return 0
  }
  ensure_concat_gui_exited || { echo "❌ 退出 Concat.app 失败，终止（请手动关闭后重跑）" >&2; exit 2; }

  # 5.8a 美颜预处理（基础美颜：磨皮/美白/YuNet ROI，~实时）
  # 只对**保留区间**做美颜（2026-11-09 优化）：剪掉的段落本来就要丢，
  # 没必要磨皮美白一遍——实测省掉约 1/3 的 CPU 时间。区间来自
  # subtitles_final.json 的 keeps（源时间，与素材同一条时间轴，对齐无风险）。
  # 文件不在就退回全片美颜（老行为）。
  BEAUTY_MP4="$BASE_DIR/3_审核/beauty_source.mp4"
  BEAUTY_RANGE_ARGS=()
  if [ -f "$BASE_DIR/3_审核/subtitles_final.json" ]; then
    BEAUTY_RANGE_ARGS=(--ranges "$BASE_DIR/3_审核/subtitles_final.json")
  fi
  echo "▶ 美颜预处理（基础磨皮+美白，ROI 跟踪${BEAUTY_RANGE_ARGS:+，仅保留区间}）..."
  "$PY_BIN" "$SCRIPT_DIR/render/beauty_filter.py" "$VIDEO_PATH" "$BEAUTY_MP4" --quiet \
    ${BEAUTY_RANGE_ARGS[@]+"${BEAUTY_RANGE_ARGS[@]}"} \
    || { echo "❌ 美颜失败，终止（Concat 路径需要美颜版作为渲染输入）" >&2; exit 2; }

  # 5.8b 封面 → 时间线（顺序不能反：第 1 帧要用封面成品）
  # BGM：文件可由环境变量 BGM_FILE 覆盖（apply_review 按页面选的曲子传）。
  # 音量默认**不传** --bgm-volume → build_concat_timeline 走自动 duck
  # （按 BGM 实测响度反推，落在人声目标响度下 14dB，见 build_concat_timeline --bgm-duck-db）。
  # 要回到老的手动系数，设 BGM_VOL 环境变量（如 BGM_VOL=0.158）。
  BGM_FILE="${BGM_FILE:-$SCRIPT_DIR/../bgm/bgm_feng_cure_trimmed.mp3}"
  BGM_ARGS=()
  if [ -f "$BGM_FILE" ]; then
    BGM_ARGS=(--bgm "$BGM_FILE")
    [ -n "${BGM_VOL:-}" ] && BGM_ARGS+=(--bgm-volume "$BGM_VOL")
  fi
  # 5.8b 封面先出（2026-11-09）：成片第 1 帧要用它。
  # 平台封面默认取视频第 0 帧，剪映那条线靠「第一帧就是封面」，concat 这边得自己烧；
  # 所以顺序必须是「先有封面成品 → 再建时间线」，否则时间线里没有图可烧。
  echo "▶ 构建封面编辑项目「${COVER_NAME}」并抽成品..."
  COVER_JPG="$BASE_DIR/3_审核/draft_cover.jpg"
  "$PY_BIN" "$SCRIPT_DIR/render/build_cover_project.py" "$BASE_DIR" \
    --video "$BEAUTY_MP4" --name "${COVER_NAME}" \
    || echo "· 封面项目构建跳过/失败（不阻塞；成片将不带封面帧）"
  if [ -f "$BASE_DIR/3_审核/cover_project.json" ]; then
    "$PY_BIN" "$SCRIPT_DIR/render/build_cover_project.py" "$BASE_DIR" --extract --4k \
      || echo "· 封面抽帧失败（成片将不带封面帧）"
  fi
  BURN_ARGS=()
  if [ -f "$COVER_JPG" ]; then
    BURN_ARGS=(--burn-cover "$COVER_JPG")
    echo "· 封面将烧进成片第 1 帧：$(basename "$COVER_JPG")"
  fi

  # 5.8c Concat 时间线（粗剪切分+字幕+音频链+BGM+封面帧，项目自动进 GUI 最近列表）
  echo "▶ 构建 Concat 时间线项目「${FILM_NAME}」..."
  "$PY_BIN" "$SCRIPT_DIR/render/build_concat_timeline.py" \
    --video "$BEAUTY_MP4" \
    --subs-final "$BASE_DIR/3_审核/subtitles_final.json" \
    --project-dir "$BASE_DIR/3_审核/proj" --name "${FILM_NAME}" \
    ${BURN_ARGS[@]+"${BURN_ARGS[@]}"} \
    ${BGM_ARGS[@]+"${BGM_ARGS[@]}"} \
    || { echo "❌ Concat 时间线构建失败" >&2; exit 2; }

  # 5.8d 剪完即回写飞书「已剪辑」
  echo "▶ 回写飞书文案状态（已剪辑）..."
  node "$SCRIPT_DIR/feishu/mark_cut_done.js" "$BASE_DIR" || echo "· 飞书回写跳过/失败（不阻塞成片交付）"

  if [ "${KEEPS_OVERRIDE:-0}" = "1" ]; then
    # 手机审核回灌：全自动，不等人——apply_review 拿到 run_cut 返回码后立即 finalize 渲染 4K
    echo ""
    echo "✅ Concat 时间线已按手机审核定稿自动构建（无需人工、无需打开 App）："
    echo "   成片项目: $BASE_DIR/3_审核/${FILM_NAME}"
    echo "   封面项目: $BASE_DIR/3_审核/${COVER_NAME}"
    echo "▶ 回灌链路继续：自动渲染 4K 成片 + 封面 → 4_发布包（apply_review 接管）"
  else
    echo ""
    echo "✅ Concat 项目就绪（未渲染，等你手改）:"
    echo "   成片项目: $BASE_DIR/3_审核/${FILM_NAME}"
    echo "   封面项目: $BASE_DIR/3_审核/${COVER_NAME}"
    echo ""
    echo "下一步（人工 + Agent）:"
    echo "   1) 打开 Concat.app → 最近列表 →「${FILM_NAME}」检查/手改时间线，"
    echo "      「${COVER_NAME}」改封面文字（改完 Cmd+S 保存）"
    echo "   2) 确认后告知 Agent，跑交付打包（4K 成片+封面 → 同一文件夹）:"
    echo "      CONCAT_SRC=\"$CONCAT_SRC\" $PY_BIN $SCRIPT_DIR/render/finalize_concat.py --project \"$BASE_DIR/3_审核/${FILM_NAME}\" --out \"$BASE_DIR/4_发布包\""
  fi
  write_state set stage=rendered
  exit 0
fi

# ── 剪映路径（RENDER=jianying，回退备选）─────────────────────────
#   剪映运行中则只产出 staging（4_剪映草稿/），退出后再跑一次 --install 即可
echo "▶ 生成剪映草稿（字幕+美颜+降噪+BGM 全配置）..."
# BGM 优先级：环境变量 > skill 内置固定副本（bgm/bgm_feng_cure_trimmed.mp3，已剪前导静音）> 旧缓存路径
BGM_FILE="${BGM_FILE:-$SCRIPT_DIR/../bgm/bgm_feng_cure_trimmed.mp3}"
BGM_VOL="${BGM_VOL:-0.158}"
BGM_ARGS=()
if [ ! -f "$BGM_FILE" ]; then
  # 内置副本缺失 → 旧缓存路径 → 缓存目录任一音乐（跨机器缓存 ID 不同）
  LEGACY="$HOME/Movies/JianyingPro/User Data/Cache/music/c273b31ada01ef5cae52b4dcaaa19e2a.mp3"
  [ -f "$LEGACY" ] && BGM_FILE="$LEGACY"
fi
if [ ! -f "$BGM_FILE" ]; then
  FALLBACK="$(ls "$HOME/Movies/JianyingPro/User Data/Cache/music/"*.mp3 2>/dev/null | head -1 || true)"
  if [ -n "$FALLBACK" ]; then BGM_FILE="$FALLBACK"; fi
fi
if [ -f "$BGM_FILE" ]; then BGM_ARGS=(--bgm "$BGM_FILE" --bgm-volume "$BGM_VOL"); fi
# 封面：build_cover.py 产出 3_审核/draft_cover.jpg（标题：飞书选题标题 > 封面.json > 首句）
echo "▶ 生成封面（抽帧+标题叠字）..."
"$PY_BIN" "$SCRIPT_DIR/render/build_cover.py" "$BASE_DIR" --video "$VIDEO_PATH" \
  || echo "· 封面生成跳过（不阻塞）"
COVER_ARGS=()
if [ -f "$BASE_DIR/3_审核/draft_cover.jpg" ]; then COVER_ARGS=(--cover "$BASE_DIR/3_审核/draft_cover.jpg"); fi
# bash 3.2（macOS 自带）下 set -u + 空数组展开会报 unbound variable，用 ${arr[@]+...} 兼容
if "$PY_BIN" "$SCRIPT_DIR/legacy_jianying/build_jianying_draft.py" "$BASE_DIR" --video "$VIDEO_PATH" \
    --name "$DRAFT_NAME" ${BGM_ARGS[@]+"${BGM_ARGS[@]}"} ${COVER_ARGS[@]+"${COVER_ARGS[@]}"} --install; then
  echo "✅ 草稿已装入剪映草稿库：「${DRAFT_NAME}」→ 打开剪映点导出即可"
  write_state set stage=draft_installed draft_name="$DRAFT_NAME"
  # 剪完即回写飞书「已剪辑」（2026-10-14 定版）：仅文案匹配模式有记录可回写；ASR-only 兜底跳过
  echo "▶ 回写飞书文案状态（已剪辑）..."
  node "$SCRIPT_DIR/feishu/mark_cut_done.js" "$BASE_DIR" || echo "· 飞书回写跳过/失败（不阻塞成片交付）"
else
  echo "· 未装入（剪映可能正在运行）。草稿已产出: $BASE_DIR/4_剪映草稿/$DRAFT_NAME"
  echo "  剪映退出后重跑: $PY_BIN $SCRIPT_DIR/legacy_jianying/build_jianying_draft.py \"$BASE_DIR\" --video \"$VIDEO_PATH\" --name \"$DRAFT_NAME\" --install"
fi

echo ""
echo "下一步（人工）——RENDER=jianying 回退路径:"
echo "   1) （可选）启动审核页人工微调: bash \"$SKILL_DIR/scripts/serve_review.sh\" \"$BASE_DIR/3_审核\" \"$VIDEO_PATH\" \"$SKILL_DIR/scripts/review_server.js\""
echo "   2) 打开剪映 → 草稿「${DRAFT_NAME}」→ 检查 → 点导出"
echo "      导出位置选 本机影片（~/Movies）下的同名文件夹「${DRAFT_NAME}」（没有就新建），封面一并导出"
echo "   3) 导出完成后说「已导出/发布」→ 自动定位成片并分发三平台存草稿"
echo "      （定位脚本: $SCRIPT_DIR/publish/find_exported_video.sh <剪口播工作区>）"
