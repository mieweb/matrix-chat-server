#!/bin/bash
# Docker-only lifecycle used by the isolated acceptance test.
set -euo pipefail
[[ -f /.dockerenv && "$2" =~ ^(hono|fastify|meteor)$ ]]
cd "/var/lib/superchat-synapse/$2"
umask 077
case "$1" in
  start)
    exec runuser -u "sc-$2" -- sh -c '
      echo $$ > data/test.pid
      exec /opt/superchat-synapse/bin/python -m synapse.app.homeserver -c homeserver.yaml
    ' >> "data/test.log" 2>&1
    ;;
  stop)
    pid=$(cat data/test.pid)
    [[ "$pid" =~ ^[0-9]+$ && "$pid" -gt 1 ]]
    grep -aq synapse.app.homeserver "/proc/$pid/cmdline"
    kill -TERM "$pid"
    for _ in {1..120}; do
      test -d "/proc/$pid" || exit 0
      sleep .1
    done
    exit 1
    ;;
  *) exit 2 ;;
esac
