#!/bin/bash
# Build the review artifact on the trusted build host, never on the live guest.
set -euo pipefail
: "${MIEWEB_UI_PATH:?Use a built checkout of the UI reference}"
: "${1:?Supply the path to a Linux x64 Meteor bundle directory}"
: "${2:?Supply an absolute destination .tar.gz path}"
cd "$(dirname "$0")/../../.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
ui=20bf36ed22abf67d224ba0e071805d79fe25aa0e
test "$(git -C "$MIEWEB_UI_PATH" rev-parse HEAD)" = "$ui"
git -C "$MIEWEB_UI_PATH" diff --quiet HEAD -- examples/superchat-lab/samples.mjs
test "$(cat "$1/.node_version.txt")" = 'v26.13.0'
git rev-parse HEAD > "$work/REVISION"
echo "$ui" > "$work/UI_REVISION"
packed=$(npm pack --silent --pack-destination "$work")
mv "$work/$packed" "$work/server.tgz"
node examples/superchat/build.mjs "$work/static"
cp "$MIEWEB_UI_PATH/examples/superchat-lab/samples.mjs" "$work/"
cp "$MIEWEB_UI_PATH/LICENSE" "$work/UI-LICENSE"
cp -R "$1" "$work/bundle"
mkdir -p "$work/examples/"{superchat,public-lab/{meteor,native,deploy},replay}
cp examples/superchat/fixtures.mjs "$work/examples/superchat/"
cp examples/replay/archive.mjs "$work/examples/replay/"
cp examples/public-lab/{archive,bridge,engines,lab,hosts,edge,matrix,scenarios,workspaces,parity-verify}.mjs "$work/examples/public-lab/"
cp examples/public-lab/native/*.mjs "$work/examples/public-lab/native/"
cp examples/public-lab/deploy/ready.mjs "$work/examples/public-lab/deploy/"
cp examples/public-lab/meteor/start.cjs "$work/examples/public-lab/meteor/"
cp examples/public-lab/deploy/*.service examples/public-lab/deploy/activate.sh "$work/"
node --input-type=module - "$work" <<'JS'
import {readFileSync,writeFileSync} from 'node:fs'
const {devDependencies:d}=JSON.parse(readFileSync('package.json'))
const dependencies={'@mieweb/matrix-chat-server':'file:server.tgz',fastify:d.fastify,hono:d.hono,mongodb:d.mongodb}
writeFileSync(process.argv[2]+'/package.json',JSON.stringify({name:'public-matrix-lab',type:'commonjs',private:true,dependencies},null,2))
JS
(cd "$work"; npm install --package-lock-only --no-fund --ignore-scripts; npm audit --audit-level=high)
# Meteor's generated main.js is CommonJS. Every native ESM entry uses .mjs.
args=()
if [ "$(uname -s)" = Darwin ]; then args+=(--no-xattrs --no-mac-metadata); fi
COPYFILE_DISABLE=1 tar "${args[@]}" -C "$work" -czf "$2" .
shasum -a 256 "$2"
