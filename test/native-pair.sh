#!/bin/sh
# Run via with-document-dbs.sh against its disposable ChimeraDB.
set -eu
cd "$(dirname "$0")/.."
uri=${MATRIX_CHIMERA_URI:?Start the isolated ChimeraDB test harness}
unset MATRIX_CHIMERA_URI MATRIX_MONGO_URI MATRIX_HOMESERVERS MATRIX_LAB_SECRET NODE_PATH
umask 077
work=$(mktemp -d "${TMPDIR:-/tmp}/matrix-native-XXXXXXXX")
trap 'rm -r "$work"' EXIT
tarball=$(npm pack --silent --pack-destination "$work")
mv "$work/$tarball" "$work/server.tgz"
cp test/native-pair.mjs "$work/"
node --input-type=module > "$work/package.json" <<'JS'
import { readFileSync } from 'node:fs'
const { fastify, mongodb } = JSON.parse(readFileSync('package.json')).devDependencies
const dependencies = { fastify, mongodb, '@mieweb/matrix-chat-server': 'file:./server.tgz' }
console.log(JSON.stringify({ private: true, dependencies }))
JS
cd "$work"
npm install --prefer-offline --ignore-scripts --no-audit --no-fund
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=127.0.0.1' \
  -addext 'subjectAltName=IP:127.0.0.1' -keyout key.pem -out cert.pem 2>/dev/null
MATRIX_CHIMERA_URI="$uri" node --test native-pair.mjs
