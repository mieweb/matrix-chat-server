#!/bin/sh
# Run the package suite with isolated, disposable databases on loopback.
set -eu
cd "$(dirname "$0")/.."
npm run build

random() { node -p "require('node:crypto').randomBytes(24).toString('hex')"; }
network=$(docker network create "matrix-storage-$(random)")
mongo=
chimera=
cleanup() {
  for id in "$mongo" "$chimera"; do
    if [ -n "$id" ]; then docker rm -fv "$id" >/dev/null 2>&1 || true; fi
  done
  docker network rm "$network" >/dev/null
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Pass credentials via environment, never via Docker command arguments.
export MONGO_INITDB_ROOT_PASSWORD MARIADB_ROOT_PASSWORD
start() {
  docker run -d --rm --network "$network" -p 127.0.0.1::27017 \
    -e MONGO_INITDB_ROOT_PASSWORD "$@"
}
uri() {
  printf 'mongodb://root:%s@%s/matrix_tests?authSource=admin&directConnection=true&retryWrites=false' \
    "$MONGO_INITDB_ROOT_PASSWORD" "$(docker port "$1" 27017/tcp)"
}

case "${1:-}" in
  --hosts|--native) MATRIX_MONGO_URI= ;; # These exercises need only ChimeraDB.
  ''|--native-three)
    MONGO_INITDB_ROOT_PASSWORD=$(random)
    mongo=$(start -e MONGO_INITDB_ROOT_USERNAME=root mongo:8)
    MATRIX_MONGO_URI=$(uri "$mongo")
    ;;
  *) echo 'Usage: sh test/with-document-dbs.sh [--hosts|--native|--native-three]' >&2; exit 2 ;;
esac
MONGO_INITDB_ROOT_PASSWORD=$(random)
MARIADB_ROOT_PASSWORD=$(random)
chimera=$(start -e MARIADB_ROOT_PASSWORD ghcr.io/mieweb/chimeradb:0.1.0-11.8)
MATRIX_CHIMERA_URI=$(uri "$chimera")
unset MONGO_INITDB_ROOT_PASSWORD MARIADB_ROOT_PASSWORD
export MATRIX_MONGO_URI MATRIX_CHIMERA_URI

node --input-type=module <<'NODE'
import { setTimeout as delay } from 'node:timers/promises'
import { MongoClient } from 'mongodb'
for (const name of ['MATRIX_MONGO_URI', 'MATRIX_CHIMERA_URI']) {
  if (!process.env[name]) continue
  // The listener can accept sockets before the initial account is ready.
  const deadline = Date.now() + 90_000
  for (;;) {
    const client = new MongoClient(process.env[name], { serverSelectionTimeoutMS: 1000 })
    try {
      await client.db().command({ ping: 1 })
      break
    } catch {
      if (Date.now() >= deadline) throw new Error(`Database for ${name} did not become ready`)
      await delay(500)
    } finally {
      await client.close()
    }
  }
}
NODE
if [ "${1:-}" = --native-three ]; then
  node --test test/native-three.mjs
  exit 0
fi
if [ "${1:-}" = --native ]; then
  sh test/native-pair.sh
  exit 0
fi
if [ "${1:-}" = --hosts ]; then
  node --test test/host-isolation.mjs
  exit 0
fi
# Separate suites share ChimeraDB's oplog clock. Keep deliberate races inside
# each test while preventing fixture cleanup from racing an unrelated suite.
node --test --test-concurrency=1 test/*.test.mjs
sh test/native-pair.sh
