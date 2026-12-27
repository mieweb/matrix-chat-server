#!/bin/bash
# Optional acceptance test only. No published ports or external federation.
set -euo pipefail
cd "$(dirname "$0")/../.."
test -f dist/index.js || { echo 'Run npm run build first.' >&2; exit 1; }
id=$(docker run -d --rm --network bridge -v "$PWD/test/interop/fixture:/setup:ro" \
  -v "$PWD/test/sdk-logging.mjs:/app/test/sdk-logging.mjs:ro" \
  -v "$PWD/test/interop:/app/test/interop:ro" -v "$PWD/package.json:/app/package.json:ro" \
  -v "$PWD/dist:/app/dist:ro" -v "$PWD/node_modules:/app/node_modules:ro" \
  node:24-trixie-slim sleep infinity)
trap 'docker stop -t 1 "$id" >/dev/null 2>&1 || true' EXIT
docker exec "$id" bash /setup/install.sh --docker-test
docker network disconnect bridge "$id"

# Reuse the lab CA and names. Start just one reference process on the Hono
# address and allow synthetic registration only after disconnecting the network.
docker exec -i "$id" node <<'JS'
const fs = require('node:fs')
const path = '/var/lib/superchat-synapse/hono/homeserver.yaml'
const config = JSON.parse(fs.readFileSync(path))
config.app_service_config_files = []
config.enable_registration = config.enable_registration_without_verification = true
config.federation_domain_whitelist = ['fastify.superchat.test:18442']
config.listeners[0].bind_addresses = ['127.0.0.1']
fs.writeFileSync(path, JSON.stringify(config))
JS
docker exec -d "$id" bash /setup/docker-peer.sh start hono
docker exec "$id" curl --retry 45 --retry-connrefused --retry-delay 1 -fs \
  http://127.0.0.1:18101/_matrix/client/versions >/dev/null
docker exec --user sc-fastify -e NODE_EXTRA_CA_CERTS=/var/lib/superchat-synapse/ca.pem "$id" \
  node /app/test/interop/synapse.mjs

# Compare the identical signed forks with Synapse's v11 state resolver.
docker exec --user sc-fastify "$id" node /app/test/interop/resolution.mjs --reference |
  docker exec -i --user sc-fastify "$id" /opt/superchat-synapse/bin/python /app/test/interop/resolution.py
