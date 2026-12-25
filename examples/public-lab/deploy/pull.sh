#!/bin/bash
# Fetch only a pinned preview. Nothing runs until the operator stages it.
set -euo pipefail
rev=${1:?Supply the full source commit}
digest=${2:?Supply the SHA-256 from the trusted build receipt}
releases=${3:-/opt/superchat-matrix/releases}
if ! [[ "$rev" =~ ^[0-9a-f]{40}$ && "$digest" =~ ^[0-9a-f]{64}$ ]]; then
  echo "Invalid commit or SHA-256." >&2
  exit 2
fi
target="$releases/$rev"
if [[ -e "$target" || -L "$target" ]]; then
  echo "Refusing to replace an existing release." >&2
  exit 1
fi
mkdir -p "$releases"
work=$(mktemp -d "$releases/.incoming.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
url="https://github.com/mieweb/matrix-chat-server/releases/download/os-preview-${rev:0:12}/matrix-lab.tar.gz"
curl --proto '=https' --proto-redir '=https' --fail --silent --show-error --location \
  --retry 2 --max-time 120 -o "$work/matrix-lab.tar.gz" "$url?download=1"
(cd "$work"; printf '%s  matrix-lab.tar.gz\n' "$digest" | sha256sum -c -)
mkdir "$work/release"
tar --no-same-owner -xzf "$work/matrix-lab.tar.gz" -C "$work/release"
test "$(cat "$work/release/REVISION")" = "$rev"
# Do not overwrite another deployment that finished while curl was running.
mv -nT "$work/release" "$target"
test ! -d "$work/release"
printf 'Verified release at %s\n' "$target"
