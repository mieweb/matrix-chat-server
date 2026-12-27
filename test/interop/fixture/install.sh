#!/bin/bash
# Disposable Docker comparison only.
set -euo pipefail
cd "$(dirname "$0")"
peers=(hono fastify meteor)
version=1.167.1
venv=/opt/superchat-synapse
[[ $# == 1 && "$1" == --docker-test && -f /.dockerenv ]] || exit 2
groupadd -f superchat
getent group superchat >/dev/null
if ! "$venv/bin/python" -c "from importlib.metadata import version; assert version('matrix-synapse') == '$version'" 2>/dev/null; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -qy --no-install-recommends python3-venv openssl ca-certificates curl
  python3 -m venv "$venv"
  "$venv/bin/pip" install --disable-pip-version-check --only-binary=:all: "matrix-synapse==$version"
fi
for peer in "${peers[@]}"; do
  if ! id "sc-$peer" >/dev/null 2>&1; then
    useradd --system --user-group --shell /usr/sbin/nologin "sc-$peer"
  fi
done
"$venv/bin/python" configure.py "$@"
