#!/bin/sh
# Build a complete Meteor runtime for a Linux x86-64 guest.
set -eu
out=${1:?Provide a new build directory}
mkdir "$out"
out=$(cd "$out" && pwd)
cd "$(dirname "$0")"
npm ci --ignore-scripts --no-audit --no-fund
meteor build "$out" --directory --server-only --architecture os.linux.x86_64
bundle="$out/bundle"
version=$(cat "$bundle/.node_version.txt")
docker run --rm --platform linux/amd64 --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$bundle:/bundle" -w /bundle/programs/server "node:${version#v}-trixie-slim" \
  npm install --omit=dev --no-audit --no-fund
find "$bundle/programs/server/npm" -name 'uws_*.node' ! -name 'uws_linux_x64_*.node' -delete
