#!/bin/bash
# Disposable Linux test environment. The guest installer uses systemd instead.
set -euo pipefail
cd "$(dirname "$0")"
mode=${1:?Supply --verify or an absolute new path for private client credentials}
if [[ "$mode" != --verify ]]; then
  [[ "$mode" == /* && ! -e "$mode" && ! -L "$mode" ]] || exit 2
fi
ports=()
for port in 18101 18102 18103; do
  external=$port
  if [[ $mode == --verify ]]; then external=; fi
  ports+=(-p "127.0.0.1:$external:$port")
done
id=$(docker run -d --rm --label superchat.disposable=true "${ports[@]}" -v "$PWD:/setup:ro" debian:trixie sleep infinity)
trap 'docker rm -f "$id" >/dev/null 2>&1 || true' EXIT
docker exec "$id" bash /setup/install.sh --docker-test
for engine in hono fastify meteor; do
  docker exec -d "$id" bash /setup/docker-peer.sh start "$engine"
done
docker exec "$id" /opt/superchat-synapse/bin/python /setup/ready.py
if [[ $mode == --verify ]]; then
  node verify.mjs "$id"
else
  umask 077
  set -o noclobber
  docker exec "$id" cat /etc/superchat-synapse.json > "$mode"
  trap - EXIT
  printf 'Stop and discard the isolated lab with docker rm -f %s\n' "$id"
fi
