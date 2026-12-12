#!/usr/bin/env bash
# concat_serve.sh — concat-cli serve 守护管理（固定 token，幂等）
# 用法: bash concat_serve.sh {start|stop|status|restart}
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
CLI="${CONCAT_CLI:-$HOME/project/Concat/src/target/release/concat-cli}"
TOKEN_FILE="${CONCAT_TOKEN_FILE:-$HOME/.concat_api_token}"
LOG="${CONCAT_SERVE_LOG:-/tmp/concat-serve.log}"
PORT="${CONCAT_PORT:-7420}"

is_running() {
  [ -f "$TOKEN_FILE" ] || return 1
  # 用 token 探活：auth 失败会直接断连（本机自适应 python3，勿用开发机写死路径）
  python3 - "$PORT" "$TOKEN_FILE" <<'PY' 2>/dev/null
import json, socket, sys
port, token = int(sys.argv[1]), open(sys.argv[2]).read().strip()
try:
    s = socket.create_connection(("127.0.0.1", port), timeout=2)
    s.sendall((json.dumps({"jsonrpc":"2.0","id":1,"method":"auth",
                           "params":{"token":token}})+"\n").encode())
    ok = b'"result"' in s.recv(4096) or b'"id"' in s.recv(4096)
    s.close()
    sys.exit(0 if ok else 1)
except Exception:
    sys.exit(1)
PY
}

case "${1:-status}" in
  start)
    if is_running; then echo "✓ serve 已在运行（127.0.0.1:${PORT}）"; exit 0; fi
    [ -f "$TOKEN_FILE" ] || { openssl rand -hex 16 > "$TOKEN_FILE"; chmod 600 "$TOKEN_FILE"; }
    nohup env CONCAT_API_TOKEN="$(cat "$TOKEN_FILE")" "$CLI" serve --json "127.0.0.1:${PORT}" ${CONCAT_ROOTS:+--root "$CONCAT_ROOTS"} > "$LOG" 2>&1 &
    sleep 1
    is_running && echo "✓ serve 已启动（127.0.0.1:${PORT}，token: ${TOKEN_FILE}）" || { echo "❌ 启动失败，看 ${LOG}"; exit 1; }
    ;;
  stop)
    pkill -f "concat-cli serve" 2>/dev/null && echo "✓ 已停止" || echo "（未在运行）"
    ;;
  restart)
    "$0" stop; sleep 1; "$0" start
    ;;
  status)
    if is_running; then echo "✓ serve 运行中（127.0.0.1:${PORT}）"; else echo "✗ serve 未运行"; fi
    ;;
  *) echo "用法: $0 {start|stop|status|restart}"; exit 1;;
esac
