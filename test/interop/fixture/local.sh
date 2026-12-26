#!/bin/bash
# Disposable Linux test environment.
set -euo pipefail
cd "$(dirname "$0")"
[[ ${1:-} == --verify ]] || exit 2
ports=()
for port in 18101 18102 18103; do
  ports+=(-p "127.0.0.1::$port")
done
id=$(docker run -d --rm --label superchat.disposable=true "${ports[@]}" -v "$PWD:/setup:ro" debian:trixie sleep infinity)
trap 'docker rm -f "$id" >/dev/null 2>&1 || true' EXIT
docker exec "$id" bash /setup/install.sh --docker-test
for engine in hono fastify meteor; do
  docker exec -d "$id" bash /setup/docker-peer.sh start "$engine"
done
docker exec "$id" /opt/superchat-synapse/bin/python /setup/ready.py
node verify.mjs "$id"
