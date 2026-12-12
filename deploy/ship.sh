#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────
# koubo-review 一键部署：本地预检 → 备份 → 上传 → 校验 → 重启 → 冒烟
#
# 用法：
#   ./ship.sh                 完整部署
#   ./ship.sh --no-restart    只传文件，不重启（重启另走 TAT）
#   ./ship.sh --check         只跑冒烟检查，不动文件
#   ./ship.sh --job <jobId>   指定冒烟用的审核任务（默认取 index 里最新未完成的）
#
# 依赖：本机 ssh 别名 koubo-server（~/.ssh/config）、admin token 文件
# 退出码：0 全通过；1 预检/上传失败；2 冒烟失败（已自动回滚）
#
# 为什么要有 Range 这项：v2.0 部署时踩过 R12——nginx 反吐 200 整段，
#   iOS Safari 拖不动进度条，但页面 200 看起来一切正常。所以每次部署都验 206。
# ─────────────────────────────────────────────────────────────
set -euo pipefail

REMOTE="${REMOTE:-koubo-server}"
APP_DIR="/opt/koubo-review"
SERVICE="koubo-review.service"
BASE="${BASE:-http://127.0.0.1:8793}"
TOKEN_FILE="${TOKEN_FILE:-$HOME/.koubo/koubo_admin_token}"

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOCAL_APP="$SRC/server/app.js"
LOCAL_PUB="$SRC/server/public"

DO_RESTART=1
CHECK_ONLY=0
JOB_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --no-restart) DO_RESTART=0 ;;
    --check)      CHECK_ONLY=1 ;;
    --job)        JOB_ARG="${2:?--job 需要 jobId}"; shift ;;
    -h|--help)    sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1（--help 看用法）" >&2; exit 1 ;;
  esac
  shift
done

say()  { printf '%s\n' "$*"; }
ok()   { printf '  ✅ %s\n' "$*"; }
bad()  { printf '  ❌ %s\n' "$*"; }
warn() { printf '  ⚠️  %s\n' "$*"; }
step() { printf '\n▶ %s\n' "$*"; }

# 远端 sha256（本机 macOS 的裸 shasum 是 SHA-1，必须显式 -a 256）
sha_local()  { shasum -a 256 "$1" | cut -d' ' -f1; }
sha_remote() { ssh "$REMOTE" "sha256sum '$1' 2>/dev/null | cut -d' ' -f1"; }

# ── 1. 本地预检 ───────────────────────────────────────────────
if [ "$CHECK_ONLY" -eq 0 ]; then
  step "本地预检"
  [ -f "$LOCAL_APP" ] || { bad "缺 $LOCAL_APP"; exit 1; }
  [ -f "$LOCAL_PUB/index.html" ] || { bad "缺 $LOCAL_PUB/index.html"; exit 1; }
  command -v node >/dev/null || { bad "本机没有 node"; exit 1; }
  node --check "$LOCAL_APP" || { bad "app.js 语法错误"; exit 1; }
  ok "app.js 语法通过（$(wc -l < "$LOCAL_APP" | tr -d ' ') 行）"
  grep -q "path.join(__dirname, 'public')" "$LOCAL_APP" \
    && ok "PUBLIC_DIR 默认值正确（R10）" \
    || { bad "PUBLIC_DIR 不是 __dirname/public，部署后会页面全 404（见文档 R10）"; exit 1; }

  # ── 算法单源（2026-11-02 定版 · 方案 A）────────────────────────
  # 旧机制：deploy/public 存一份 compute_keeps.js 副本，部署时 diff 拦「漏同步」。
  #   实测 2026-11-02 就漂过一次——管线侧修了开场静音（acf23a1），副本还停在
  #   11-01 的 1d510af，于是本次部署被自己的预检挡住（exit 1）。发现得太晚，
  #   而且没有任何自动修复路径，只能人工 cp。
  # 新机制：副本**不进版本控制**（.gitignore），每次部署从管线版【物化】再上传。
  #   单源 → 文件级漂移在机制上不可能发生；管线改了算法，下次部署自动带上。
  PIPE_LIB="${PIPE_LIB:-}"
  if [ -z "$PIPE_LIB" ]; then
    # 逐个探测（不用 ls 多路径：某条不存在时 ls 返回 2，set -e + pipefail 会直接退出）
    for _cand in \
      "$SRC/../transcribe/scripts/lib/compute_keeps.js" \
      "$HOME/.koubo/transcribe/scripts/lib/compute_keeps.js" ; do
      if [ -f "$_cand" ]; then PIPE_LIB="$_cand"; break; fi
    done
  fi
  [ -n "$PIPE_LIB" ] && [ -f "$PIPE_LIB" ] \
    || { bad "找不到管线版 compute_keeps.js（PIPE_LIB）——拒绝盲发"; exit 1; }
  cp -f "$PIPE_LIB" "$LOCAL_PUB/compute_keeps.js"
  ALGO_SHA="$(sha_local "$PIPE_LIB" | cut -c1-12)"
  ok "算法已从管线版物化（sha ${ALGO_SHA} · $(wc -l < "$PIPE_LIB" | tr -d ' ') 行）"
  say "     源：${PIPE_LIB}"

  ssh -o ConnectTimeout=10 "$REMOTE" true 2>/dev/null || { bad "连不上 $REMOTE"; exit 1; }
  ok "SSH 通"
fi

# ── 2. 备份 + 上传 ────────────────────────────────────────────
TS="$(date +%Y%m%d-%H%M%S)"
BACKUP="$APP_DIR/server/.rollback/$TS"
if [ "$CHECK_ONLY" -eq 0 ]; then
  step "备份远端现有版本 → $BACKUP"
  ssh "$REMOTE" "mkdir -p '$BACKUP' && cp -a '$APP_DIR/server/app.js' '$BACKUP/app.js' 2>/dev/null; \
                 cp -a '$APP_DIR/server/public' '$BACKUP/public' 2>/dev/null; true"
  ssh "$REMOTE" "[ -f '$BACKUP/app.js' ] && echo found || echo empty" | grep -q found \
    && ok "已备份（保留最近 5 份）" || warn "首次部署，无旧版本可备份"
  ssh "$REMOTE" "ls -1dt '$APP_DIR/server/.rollback'/* 2>/dev/null | tail -n +6 | xargs -r rm -rf" || true

  step "上传 app.js + public/"
  # 先传临时名再 mv，避免传一半被请求读到
  scp -q "$LOCAL_APP"       "$REMOTE:$APP_DIR/server/.app.js.new"
  scp -q "$LOCAL_PUB/index.html"       "$REMOTE:$APP_DIR/server/public/.index.html.new"
  scp -q "$LOCAL_PUB/compute_keeps.js" "$REMOTE:$APP_DIR/server/public/.compute_keeps.js.new"
  ssh "$REMOTE" "cd '$APP_DIR/server' && mv -f .app.js.new app.js && \
                 mv -f public/.index.html.new public/index.html && \
                 mv -f public/.compute_keeps.js.new public/compute_keeps.js && \
                 chmod 644 app.js public/index.html public/compute_keeps.js"

  step "校验文件一致性"
  for pair in "$LOCAL_APP:$APP_DIR/server/app.js" \
              "$LOCAL_PUB/index.html:$APP_DIR/server/public/index.html" \
              "$LOCAL_PUB/compute_keeps.js:$APP_DIR/server/public/compute_keeps.js"; do
    l="${pair%%:*}"; r="${pair#*:}"
    if [ "$(sha_local "$l")" = "$(sha_remote "$r")" ]; then
      ok "$(basename "$r") 一致"
    else
      bad "$(basename "$r") 校验失败"; exit 1
    fi
  done

  # ── BGM 曲库（2026-11-09）──────────────────────────────────
  # 只同步「45s 试听片段 + 清单」：整轨（38MB）留在本机，出片时才用；
  # 服务器上没有整轨也不影响审核页——页面只做到"听一下、选一条"。
  step "同步 BGM 试听片段"
  BGM_LOCAL="$SRC/../bgm"
  if [ -d "$BGM_LOCAL/preview" ] && [ -f "$BGM_LOCAL/library.json" ]; then
    ssh "$REMOTE" "mkdir -p '$APP_DIR/data/bgm'"
    # --exclude library.json：它和试听片段同目录，不加这条会被 --delete 顺手删掉
    rsync -az --delete --exclude 'library.json' \
      "$BGM_LOCAL/preview/" "$REMOTE:$APP_DIR/data/bgm/"
    scp -q "$BGM_LOCAL/library.json" "$REMOTE:$APP_DIR/data/bgm/.library.json.new"
    ssh "$REMOTE" "mv -f '$APP_DIR/data/bgm/.library.json.new' '$APP_DIR/data/bgm/library.json'"
    if [ "$(sha_local "$BGM_LOCAL/library.json")" = "$(sha_remote "$APP_DIR/data/bgm/library.json")" ]; then
      ok "BGM 试听 $(ls -1 "$BGM_LOCAL/preview" | wc -l | tr -d ' ') 条 + 清单已同步"
    else
      bad "BGM 清单校验失败"; exit 1
    fi
  else
    warn "本地缺 bgm/preview 或 bgm/library.json，跳过（页面选曲面板会隐藏）"
    warn "补法：python3 pipeline/bgm/build_library.py"
  fi
fi

# ── 3. 重启 ──────────────────────────────────────────────────
if [ "$CHECK_ONLY" -eq 0 ] && [ "$DO_RESTART" -eq 1 ]; then
  step "重启 $SERVICE"
  if ssh "$REMOTE" "sudo -n systemctl restart $SERVICE" 2>/dev/null; then
    sleep 2
    ssh "$REMOTE" "systemctl is-active $SERVICE" | grep -qx active \
      && ok "服务已重启并 active" || { bad "重启后不是 active"; }
  else
    warn "当前账号无免密 sudo，无法重启（文件已更新，但跑的还是旧进程）"
    warn "二选一：在 WorkBuddy 里说「重启 koubo-review」（走 TAT），或服务器上 sudo systemctl restart $SERVICE"
    DO_RESTART=0
  fi
fi

# ── 4. 冒烟 ──────────────────────────────────────────────────
step "冒烟检查"
[ "$DO_RESTART" -eq 0 ] && [ "$CHECK_ONLY" -eq 0 ] && warn "以下结果来自旧进程，只反映磁盘/网关状态"

FAIL=0
chk() { local name="$1" want="$2"; shift 2; local got; got="$("$@" 2>/dev/null || true)"
  if [ "$got" = "$want" ]; then ok "$name"; else bad "${name}（期望 ${want}，实得 ${got:-空}）"; FAIL=1; fi; }

chk "healthz" "ok" bash -c "curl -fsS --noproxy '*' '$BASE/healthz'"

# 状态码类
code() { curl -s -o /dev/null -w '%{http_code}' --noproxy '*' "$1"; }
chk "错 token 应 404" "404" code "$BASE/api/jobs?k=definitely-wrong"
chk "根路径应 404"    "404" code "$BASE/"

# 版本握手（2026-11-02）：线上 /api/version 的 app 版本必须等于本地 app.js 的 VERSION。
# 抓这个是因为「文件传上去了但进程没重启」时一切看起来都正常，只有版本号会露馅。
LOCAL_VER="$(sed -n "s/^const VERSION = '\([^']*\)'.*/\1/p" "$LOCAL_APP" | head -1)"
if [ -n "$LOCAL_VER" ]; then
  REMOTE_VER="$(curl -s --noproxy '*' "$BASE/api/version" | python3 -c "import json,sys;print(json.load(sys.stdin).get('app',''))" 2>/dev/null || true)"
  if [ "$REMOTE_VER" = "$LOCAL_VER" ]; then
    ok "线上版本 = 本地版本（${LOCAL_VER}）"
  else
    bad "线上版本 ${REMOTE_VER:-未知} ≠ 本地 ${LOCAL_VER}——多半是文件更新了但服务没重启"
    FAIL=1
  fi
fi

# 挑一个任务做页面 + Range 检查
if [ -f "$TOKEN_FILE" ]; then
  TOK="$(cat "$TOKEN_FILE")"
  JOB="$JOB_ARG"
  if [ -z "$JOB" ]; then
    JOB="$(curl -s --noproxy '*' "$BASE/api/jobs?k=$TOK" | python3 -c '
import json,sys
try: d=json.load(sys.stdin)
except Exception: sys.exit()
js=[j for j in d.get("jobs",[]) if not j.get("complete")] or d.get("jobs",[])
js.sort(key=lambda x: str(x.get("createdAt","")))
print(js[-1]["jobId"] if js else "")' 2>/dev/null || true)"
  fi
  if [ -n "$JOB" ]; then
    JT="$(ssh "$REMOTE" "python3 -c \"import json;print(json.load(open('$APP_DIR/data/jobs/$JOB/bundle.json'))['jobToken'])\"" 2>/dev/null || true)"
    if [ -n "$JT" ]; then
      want_bytes="$(wc -c < "$LOCAL_PUB/index.html" | tr -d ' ')"
      got_bytes="$(curl -s -o /dev/null -w '%{size_download}' --noproxy '*' "$BASE/r/$JOB/?k=$JT")"
      if [ "$got_bytes" = "$want_bytes" ]; then ok "审核页 200 且字节数与本地 index.html 一致（${want_bytes}）"
      else bad "审核页字节数不符（期望 ${want_bytes}，实得 ${got_bytes:-空}）——多半是 PUBLIC_DIR（R10）"; FAIL=1; fi

      # R12 回归：Range 必须真的切
      hdr="$(curl -s -o /dev/null -D - --noproxy '*' -r 0-1023 "$BASE/r/$JOB/audio.mp3?k=$JT")"
      st="$(printf '%s' "$hdr" | head -1 | grep -o ' [0-9]\{3\}' | tr -d ' ')"
      len="$(printf '%s' "$hdr" | grep -i '^content-length:' | tr -d '\r' | awk '{print $2}')"
      cr="$(printf '%s' "$hdr" | grep -ci '^content-range:')"
      if [ "$st" = "206" ] && [ "$len" = "1024" ] && [ "$cr" -ge 1 ]; then
        ok "音频 Range → 206 / 1024 B / 带 content-range"
      else
        bad "音频 Range 异常（状态 ${st:-空}，长度 ${len:-空}，content-range ${cr} 条）——nginx 又吞 Range 了，见 R12"; FAIL=1
      fi

      # 成片复检页（2026-11-02）：final.mp3 必须同样吃 Range，否则用户拖动进度条会跳回开头
      FJOB="$(ssh "$REMOTE" "ls -d '$APP_DIR'/data/jobs/*/final.mp3 2>/dev/null | head -1" | xargs -r dirname | xargs -r basename || true)"
      if [ -n "$FJOB" ]; then
        FT="$(ssh "$REMOTE" "python3 -c \"import json;print(json.load(open('$APP_DIR/data/jobs/$FJOB/bundle.json'))['jobToken'])\"" 2>/dev/null || true)"
        if [ -n "$FT" ]; then
          fhdr="$(curl -s -o /dev/null -D - --noproxy '*' -r 0-1023 "$BASE/r/$FJOB/final.mp3?k=$FT")"
          fst="$(printf '%s' "$fhdr" | head -1 | grep -o ' [0-9]\{3\}' | tr -d ' ')"
          flen="$(printf '%s' "$fhdr" | grep -i '^content-length:' | tr -d '\r' | awk '{print $2}')"
          if [ "$fst" = "206" ] && [ "$flen" = "1024" ]; then
            ok "成片音频 final.mp3 Range → 206 / 1024 B（${FJOB}）"
          else
            bad "final.mp3 Range 异常（状态 ${fst:-空}，长度 ${flen:-空}）——复检页拖不动进度条"; FAIL=1
          fi
        fi
      else
        warn "服务器上还没有带 final.mp3 的任务，跳过成片音频 Range 检查"
      fi
      # BGM 曲库（2026-11-09）：清单能读、试听片段吃 Range
      BGMJSON="$(curl -s --noproxy '*' "$BASE/r/$JOB/bgm/index.json?k=$JT")"
      BGMFIRST="$(printf '%s' "$BGMJSON" | python3 -c 'import json,sys;d=json.load(sys.stdin);t=d.get("tracks") or [];print(len(t), t[0]["id"] if t else "")' 2>/dev/null || true)"
      BGMN="${BGMFIRST%% *}"; BGMID="${BGMFIRST#* }"
      if [ "${BGMN:-0}" -gt 0 ] 2>/dev/null; then
        ok "BGM 曲库 ${BGMN} 首（首条 ${BGMID}）"
        bhdr="$(curl -s -o /dev/null -D - --noproxy '*' -r 0-1023 "$BASE/r/$JOB/bgm/$BGMID.mp3?k=$JT")"
        bst="$(printf '%s' "$bhdr" | head -1 | grep -o ' [0-9]\{3\}' | tr -d ' ')"
        blen="$(printf '%s' "$bhdr" | grep -i '^content-length:' | tr -d '\r' | awk '{print $2}')"
        if [ "$bst" = "206" ] && [ "$blen" = "1024" ]; then
          ok "试听片段 Range → 206 / 1024 B"
        else
          bad "试听片段 Range 异常（状态 ${bst:-空}，长度 ${blen:-空}）——iOS 上点▶听不到"; FAIL=1
        fi
      else
        bad "BGM 曲库为空：审核页不会显示选曲面板（查 $APP_DIR/data/bgm/library.json）"; FAIL=1
      fi
    else
      warn "取不到 $JOB 的 jobToken，跳过页面与 Range 检查"
    fi
  else
    warn "服务器上还没有任务，跳过页面与 Range 检查"
  fi
else
  warn "没有 admin token（${TOKEN_FILE}），跳过任务相关检查"
fi

# 进程信息（日志由 systemd 以 root 写，读不到就跳过）
step "服务状态"
ssh "$REMOTE" "systemctl is-active $SERVICE; systemctl show -p ActiveEnterTimestamp --value $SERVICE" || true
ssh "$REMOTE" "tail -3 '$APP_DIR/logs/service.log' 2>/dev/null" || true

# ── 5. 失败回滚 ──────────────────────────────────────────────
if [ "$FAIL" -ne 0 ]; then
  step "冒烟未通过"
  if [ "$CHECK_ONLY" -eq 0 ] && ssh "$REMOTE" "[ -f '$BACKUP/app.js' ]" 2>/dev/null; then
    warn "回滚到 $BACKUP"
    ssh "$REMOTE" "cp -a '$BACKUP/app.js' '$APP_DIR/server/app.js' && \
                   cp -a '$BACKUP/public/.' '$APP_DIR/server/public/'" || true
    ssh "$REMOTE" "sudo -n systemctl restart $SERVICE" 2>/dev/null || warn "回滚后需手动重启服务"
    bad "已回滚，请查 $APP_DIR/logs/service.log"
  else
    bad "没有可回滚的备份，请手工排查"
  fi
  exit 2
fi

say ""
say "✅ 部署完成（${TS}）${ALGO_SHA:+ · 算法 sha ${ALGO_SHA}}"
