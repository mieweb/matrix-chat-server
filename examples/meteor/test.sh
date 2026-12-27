#!/bin/sh
# Install the supplied npm tarball into a disposable app with its own local Mongo.
set -eu
app=$(mktemp -d "${TMPDIR:-/tmp}/matrix-meteor-XXXXXXXX")
pid=
cleanup() {
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -r "$app"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
cp "${1:?Supply the path to the npm pack tarball}" "$app/server.tgz"
cd "$(dirname "$0")"
mkdir "$app/tests"
cp smoke.mjs "$app/tests/"
if [ -n "${SUPERCHAT_SAMPLES:-}" ]; then
  cp ../replay/archive.mjs "$app/tests/"
  cp "$SUPERCHAT_SAMPLES" "$app/tests/samples.mjs"
fi
mkdir "$app/.meteor"
cp .meteor/versions .meteor/release .meteor/platforms .meteor/packages "$app/.meteor/"
cp -R package.json server "$app/"
cd "$app"
npm install --no-save --no-audit --no-fund --ignore-scripts ./server.tgz

# Only this temporary copy can create the fixture accounts.
unset MONGO_URL MONGO_OPLOG_URL METEOR_SETTINGS
export METEOR_MONGO_BIND_IP=127.0.0.1
MATRIX_TEST_USERS=$(node --input-type=module <<'NODE'
import { randomUUID } from 'node:crypto'
const users = new Set(['matrix-test'])
if (process.env.SUPERCHAT_SAMPLES) {
  const { samples } = await import('./tests/samples.mjs')
  for (const sample of samples) for (const { id } of sample.participants) users.add(id)
}
process.stdout.write(JSON.stringify([...users].map(username => ({ username, password: randomUUID() }))))
NODE
)
export MATRIX_TEST_USERS
cat >> server/main.js <<'JS'
Meteor.startup(async () => {
  for (const account of JSON.parse(process.env.MATRIX_TEST_USERS)) await Accounts.createUserAsync(account)
})
JS
port=$(node -e "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close() })")
export ROOT_URL="http://127.0.0.1:$port"
meteor run --once --no-release-check --port "127.0.0.1:$port" --app-port 127.0.0.1: &
pid=$!
node tests/smoke.mjs "$pid"
# The isolation runner uses an extra pipe so no credentials or logs cross it.
if [ "${MATRIX_TEST_HOLD:-}" = 1 ]; then
  printf '%s\n' "$port" >&3
  read -r stop <&3
fi
