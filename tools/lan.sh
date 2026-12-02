#!/bin/sh
# BillingWeb 局域网服务开关 —— 在**普通终端**里直接用，不要求 node 在 PATH
#
#   sh tools/lan.sh start [端口]     启动（默认 4173；已在跑则不动）
#   sh tools/lan.sh stop             停止
#   sh tools/lan.sh status           看状态 + 访问地址
#   sh tools/lan.sh restart [端口]   重启（改完服务端代码用这个）
#
# 后台进程是 detached 新会话：关掉这个终端、关掉 WorkBuddy 都不影响它。
# 想开机自启 / 崩溃自愈，用 launchd 那条路：sh tools/install-lan-service.sh
set -e
DIR="$(cd "$(dirname "$0")/.." && pwd)"
B="$DIR/tools/start-lan-bg.js"
CMD="${1:-start}"
PORT="${2:-4173}"

find_node() {
  if command -v node >/dev/null 2>&1; then command -v node; return; fi
  N="$(ls -d "$HOME"/.workbuddy/binaries/node/versions/*/bin/node 2>/dev/null | sort -V | tail -1)"
  if [ -n "$N" ] && [ -x "$N" ]; then echo "$N"; return; fi
  for c in /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -x "$c" ] && { echo "$c"; return; }
  done
  echo ""
}

NODE="$(find_node)"
if [ -z "$NODE" ]; then
  echo "✗ 找不到 node（PATH、WorkBuddy 运行时、homebrew 都没有）" >&2
  exit 1
fi

case "$CMD" in
  start)   exec "$NODE" "$B" "$PORT" ;;
  stop)    exec "$NODE" "$B" --stop ;;
  status)  exec "$NODE" "$B" --status ;;
  restart)
    "$NODE" "$B" --stop || true
    sleep 1
    exec "$NODE" "$B" "$PORT"
    ;;
  *)
    echo "用法: sh tools/lan.sh start|stop|status|restart [端口]" >&2
    exit 1
    ;;
esac
