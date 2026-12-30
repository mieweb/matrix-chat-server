#!/bin/sh
# Run from matrix-chat-server with its locked development dependencies installed.
set -eu
umask 077
repo=$PWD
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
working=$(mktemp -d "${TMPDIR:-/tmp}/matrix-rollback-XXXXXXXX")
trap 'rm -rf "$working"' EXIT
trap 'exit 1' INT TERM HUP
export npm_config_update_notifier=false npm_config_cache="$working/cache" npm_config_offline=true
test -x "$repo/node_modules/.bin/tsc"
for image in mongo:8 ghcr.io/mieweb/chimeradb:0.1.0-11.8; do
  docker image inspect "$image" --format '{{index .RepoTags 0}} {{.Id}}' || exit 1
done
node --version
test "$(node --version)" = v24.18.0
for version in legacy candidate; do
  case $version in
    legacy) ref=3f4613b7c9cf70c56530b32008e1c5ab8eccf3e2 ;;
    candidate) ref=f0edf483cffdb08367844cf8969983ee1133b962 ;;
  esac
  echo "$version $ref"
  mkdir "$working/$version"
  git archive "$ref" | tar xf - -C "$working/$version"
  ln -s "$repo/node_modules" "$working/$version/node_modules"
  (cd "$working/$version" && node_modules/.bin/tsc -p tsconfig.json)
done
cd "$working/candidate"
cp "$here/rollback.mjs" .
# Reuse the pinned harness for loopback-only databases, readiness and cleanup.
# Reject unexpected source changes before starting Docker containers.
node --input-type=module <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs'
let harness = readFileSync('test/with-document-dbs.sh', 'utf8')
for (const [original, replacement] of [
  ['docker run -d --rm', 'docker run -d --pull=never --rm'],
  ['  node --test test/native-three.mjs\n', '  node rollback.mjs\n  node --test test/recovery.test.mjs\n'],
]) {
  if (harness.split(original).length !== 2) throw Error('Unexpected database harness')
  harness = harness.replace(original, replacement)
}
writeFileSync('test/rollback-harness.sh', harness, { flag: 'wx' })
NODE
sh test/rollback-harness.sh --native-three
# This file is created by the driver only after all rollback assertions succeed.
if [ ! -f rollback-passed ]; then
  echo 'The database harness did not complete the rollback rehearsal.' >&2
  exit 1
fi
node --test test/federation-recovery.test.mjs test/federation-restore.test.mjs
