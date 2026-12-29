#!/bin/sh
# Pack once, then install with no network and an empty npm cache.
set -eu
cd "$(dirname "$0")/.."
npm run pack:chat
work=$(mktemp -d "${TMPDIR:-/tmp}/chat-acceptance-XXXXXXXX")
trap 'rm -rf "$work"' EXIT
tarball="$PWD/matrix-chat-$(node -p "require('./package.json').version").tgz"
(cd "$work" && npm install --offline --cache "$work/cache" --ignore-scripts --no-audit --no-fund "$tarball")
export MATRIX_CHAT_BINARY="$work/node_modules/.bin/matrix-chat"
node --test --test-concurrency=3 test/launcher.test.mjs test/launcher-help.test.mjs test/launcher-guests.test.mjs \
  test/launcher-oidc.test.mjs test/launcher-sdk.test.mjs browser/verify*.mjs
