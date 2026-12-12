#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────
# 装/卸「视频收件站」：手机浏览器上传大视频到 Mac（绕开飞书 30MB 下载上限）
#
#   ./install_inbox.sh              安装并启动（launchd，开机自启）
#   ./install_inbox.sh --uninstall  卸载
#   ./install_inbox.sh --status     状态 + 手机访问地址
#
# 固定入口：http://<Bonjour 名>.local:8793/?t=<koubo_admin_token>
#   —— 走 mDNS，要求手机和 Mac 连同一个 Wi-Fi；服务已双栈监听（IPv4+IPv6）。
# 最稳入口：http://<Tailscale IP>:8793/?t=<koubo_admin_token>（跨网络、IP 固定）
# 备用：http://<Mac 的局域网 IP>:8793/?t=<koubo_admin_token>（换 IP 会失效）
# 2026-11-13：支持一次选多条；上传默认【只入库、不自动开剪】。
# 想剪某条在页面点「开剪」（或 inbox_ctl.py cut <id>），串行队列才触发
# Hermes headless 接片（A 分支），完成群里发审核链接。
# ─────────────────────────────────────────────────────────────
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER="$HERE/inbox_server.py"
LABEL="local.koubo-inbox"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PROFILE="$HOME/.koubo"
LOG="$PROFILE/inbox_server.log"

say()  { printf '%s\n' "$*"; }
ok()   { printf '  ✅ %s\n' "$*"; }
bad()  { printf '  ❌ %s\n' "$*"; }
warn() { printf '  ⚠️  %s\n' "$*"; }

PY="$(command -v /usr/bin/python3 || command -v python3)"

case "${1:-install}" in
  --uninstall|uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    ok "已卸载"
    exit 0
    ;;
  --status|status)
    if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then ok "launchd 已加载"; else warn "未加载（下次登录会自动加载，或见下方手动命令）"; fi
    lsof -iTCP:8793 -sTCP:LISTEN >/dev/null 2>&1 && ok "8793 端口在监听" || warn "8793 未监听"
    SCRIPT="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:1' "$PLIST" 2>/dev/null || true)"
    say "  plist 指向: ${SCRIPT:-（读不到，$PLIST 可能缺失）}"
    [ -f "$SCRIPT" ] || { warn "plist 指向的脚本不存在！重跑 $(basename "$0") 修复"; }
    TOKEN="$(cat "$PROFILE/koubo_admin_token" 2>/dev/null || true)"
    LHOST="$(/usr/sbin/scutil --get LocalHostName 2>/dev/null || true)"
    say "— 固定入口（IP 变了也不用改；需手机和 Mac 同一个 Wi-Fi）—"
    if [ -n "$LHOST" ]; then say "  http://$LHOST.local:8793/?t=$TOKEN"; else warn "取不到 Bonjour 名，只能用下面的 IP 链接"; fi
    say "— 备用：当前局域网 IP（换 IP 后会失效）—"
    for ip in $(ifconfig 2>/dev/null | grep 'inet ' | grep -v 127.0.0.1 | awk '{print $2}' | grep -v '^100\.'); do
      say "  http://$ip:8793/?t=$TOKEN"
    done
    say "— 外网（手机需连 Tailscale）—"
    say "  http://100.72.228.101:8793/?t=$TOKEN"
    say "— 日志 —"; tail -5 "$LOG" 2>/dev/null || say "(暂无)"
    exit 0
    ;;
esac

[ -f "$SERVER" ] || { bad "找不到 $SERVER"; exit 1; }
[ -n "$PY" ] || { bad "找不到 python3"; exit 1; }
[ -f "$PROFILE/koubo_admin_token" ] || { bad "缺 admin token"; exit 1; }

say "▶ 安装视频收件站"
ok "python: $PY"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Desktop/output/inbox"

cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$PY</string><string>$SERVER</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>$PROFILE/inbox_server.out.log</string>
  <key>StandardErrorPath</key><string>$PROFILE/inbox_server.err.log</string>
</dict>
</plist>
PLIST_EOF
ok "plist：$PLIST"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
if launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null && launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
  sleep 2
  if lsof -iTCP:8793 -sTCP:LISTEN >/dev/null 2>&1; then
    ok "已启动，8793 在监听"
  else
    warn "launchd 加载了但端口未起，看 $PROFILE/inbox_server.err.log"
  fi
else
  warn "launchd 装不上（系统拒绝），改用 nohup 临时进程"
  nohup "$PY" "$SERVER" >> "$PROFILE/inbox_server.out.log" 2>&1 &
  disown 2>/dev/null || true
  # 2026-11-11：nohup 在自动化/非登录 shell 里常随会话退出被回收，
  # 以前这里只要「当时」端口在听就报 ✅，实际几秒后服务就没了。等 3 秒再验，
  # 并把「下次登录会自动加载」与手动恢复命令如实打出来，不再假报成功。
  sleep 3
  if lsof -iTCP:8793 -sTCP:LISTEN >/dev/null 2>&1; then
    ok "nohup 临时进程已启动（不受 launchd 托管，重启后不保活）"
    say "  plist 已写好，下次登录会自动接管；要立刻由 launchd 托管，在 Mac 终端跑："
    say "  launchctl bootstrap gui/$(id -u) $PLIST"
  else
    bad "临时进程没活下来；服务当前不可用。请在 Mac 终端执行："
    say "  launchctl bootstrap gui/$(id -u) $PLIST"
    exit 1
  fi
fi
