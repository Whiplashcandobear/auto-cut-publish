#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────
# 装/卸「页面点了出片 → 本机自动接手」的常驻 watcher
#
#   ./install_watcher.sh                安装并立即启动（优先 launchd，装不上自动退回 nohup）
#   ./install_watcher.sh --uninstall    停掉并卸载
#   ./install_watcher.sh --status       看状态（含最近日志）
#   ./install_watcher.sh --node <path>  手动指定 node（自动找不到时用）
#   ./install_watcher.sh --fg           前台跑（调试用，Ctrl-C 结束）
#
# node 自动查找顺序：NODE_BIN 环境变量 → 参数 --node → WorkBuddy versions/<current 里写的版本>
#   → versions/*/bin/node 里最新的 → /opt/homebrew/bin/node → /usr/local/bin/node → PATH 里的 node
#
# 为什么优先 launchd：开机自启 + 崩了自动拉起。launchctl 若被系统拒绝（Input/output error），
#   脚本自动退回 nohup 常驻（能挺过关终端，但重启后要再跑一次本脚本）。
# ─────────────────────────────────────────────────────────────
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WATCHER="$HERE/review_watcher.js"
LABEL="local.koubo-review-watcher"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PROFILE="$HOME/.koubo"
LOG="$PROFILE/review_watcher.log"
LOCK="$PROFILE/review_watcher.lock"

say()  { printf '%s\n' "$*"; }
ok()   { printf '  ✅ %s\n' "$*"; }
bad()  { printf '  ❌ %s\n' "$*"; }
warn() { printf '  ⚠️  %s\n' "$*"; }

NODE_OVERRIDE=""
ACTION="install"
while [ $# -gt 0 ]; do
  case "$1" in
    --uninstall|uninstall) ACTION="uninstall" ;;
    --status|status)       ACTION="status" ;;
    --fg)                  ACTION="fg" ;;
    --node)                NODE_OVERRIDE="${2:?--node 需要路径}"; shift ;;
    -h|--help)             sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1"; exit 1 ;;
  esac
  shift
done

# ── 找 node ───────────────────────────────────────────────
find_node() {
  local c v verfile
  [ -n "${NODE_BIN:-}" ] && [ -x "${NODE_BIN}" ] && { printf '%s' "$NODE_BIN"; return; }
  [ -n "$NODE_OVERRIDE" ] && [ -x "$NODE_OVERRIDE" ] && { printf '%s' "$NODE_OVERRIDE"; return; }

  # WorkBuddy：versions/current 是「装着版本号的文本文件」，不是软链
  verfile="$HOME/.workbuddy/binaries/node/versions/current"
  if [ -f "$verfile" ]; then
    v="$(tr -d '[:space:]' < "$verfile" 2>/dev/null || true)"
    c="$HOME/.workbuddy/binaries/node/versions/$v/bin/node"
    [ -n "$v" ] && [ -x "$c" ] && { printf '%s' "$c"; return; }
  fi
  # 任意版本目录里最新的那个可执行 node
  for c in $(ls -1dt "$HOME"/.workbuddy/binaries/node/versions/*/bin/node 2>/dev/null); do
    [ -x "$c" ] && { printf '%s' "$c"; return; }
  done
  for c in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    [ -x "$c" ] && { printf '%s' "$c"; return; }
  done
  if c="$(command -v node 2>/dev/null || true)" && [ -n "$c" ] && [ -x "$c" ]; then
    printf '%s' "$c"; return
  fi
  printf ''      # 找不到
}

case "$ACTION" in
  uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    if [ -f "$LOCK" ]; then
      pid="$(sed -n 's/.*"pid":[[:space:]]*\([0-9]*\).*/\1/p' "$LOCK" 2>/dev/null || true)"
      [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
      rm -f "$LOCK"
    fi
    ok "已卸载（launchd 条目已删、进程已停）"
    exit 0
    ;;
  status)
    if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
      ok "launchd 已加载（开机自启）"
    else
      warn "launchd 未加载（可能用的是 nohup 模式）"
    fi
    if [ -f "$LOCK" ]; then
      pid="$(sed -n 's/.*"pid":[[:space:]]*\([0-9]*\).*/\1/p' "$LOCK" 2>/dev/null || true)"
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then ok "watcher 在跑（PID ${pid}）"
      else warn "lock 文件还在但进程 $pid 不在了（残留锁，重跑安装即可接管）"; fi
    else
      warn "watcher 没在跑"
    fi
    say "— 最近日志 —"
    tail -6 "$LOG" 2>/dev/null || say "(暂无日志)"
    exit 0
    ;;
esac

[ -f "$WATCHER" ] || { bad "找不到 $WATCHER"; exit 1; }
[ -f "$PROFILE/koubo_admin_token" ] || { bad "缺 admin token：$PROFILE/koubo_admin_token"; exit 1; }

NODE="$(find_node)"
if [ -z "$NODE" ]; then
  bad "找不到 node"
  say "   试过：WorkBuddy versions/current、versions/*/bin/node、/opt/homebrew/bin/node、/usr/local/bin/node、PATH"
  say "   指定一个再跑：./install_watcher.sh --node /你的/node/路径   （或 export NODE_BIN=...）"
  say "   怎么找：在终端执行  ls -d ~/.workbuddy/binaries/node/versions/*/bin/node"
  exit 1
fi

if [ "$ACTION" = "fg" ]; then
  say "▶ 前台运行（Ctrl-C 结束）"
  ok "node: $NODE ($("$NODE" -v))"
  exec "$NODE" "$WATCHER" --interval 20 --verbose
fi

say "▶ 安装 watcher"
ok "node:  $NODE ($("$NODE" -v))"
ok "脚本:  $WATCHER"
mkdir -p "$HOME/Library/LaunchAgents"

cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>$WATCHER</string>
    <string>--interval</string><string>20</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>$PROFILE/review_watcher.out.log</string>
  <key>StandardErrorPath</key><string>$PROFILE/review_watcher.err.log</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
</dict>
</plist>
PLIST_EOF
ok "plist：$PLIST"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
if launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null && launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
  sleep 2
  ok "launchd 已加载并启动（开机自启、崩了自动拉起）"
else
  warn "launchd 装不上（系统拒绝 bootstrap），改用 nohup 常驻"
  rm -f "$LOCK"
  nohup "$NODE" "$WATCHER" --interval 20 >> "$PROFILE/review_watcher.out.log" 2>&1 &
  disown 2>/dev/null || true
  sleep 2
  if [ -f "$LOCK" ]; then
    ok "nohup 模式已启动（关终端不退出；**重启电脑后要再跑一次本脚本**）"
  else
    bad "启动失败，看 $PROFILE/review_watcher.err.log"
    exit 1
  fi
fi

say ""
say "验证：$0 --status"
say "卸载：$0 --uninstall"
