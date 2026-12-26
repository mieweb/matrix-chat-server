#!/bin/bash
# Run from a verified, extracted release on the established SuperChat lab guest.
set -euo pipefail
cd "$(dirname "$0")"
release=$PWD
base=/opt/superchat-matrix
lab=/opt/superchat
rev=$(cat REVISION)
test "$release" = "$base/releases/$rev"
test "$(cat "$lab/REVISION")" = "$(cat UI_REVISION)"
swap_link() {
  ln -s "$1" "$2.new.$$"
  mv -Tf "$2.new.$$" "$2"
}
case "${1:-}" in
  stage)
    # A fresh install must not take down a working gateway if a peer is absent.
    runuser -u superchat -- test -r /etc/superchat-synapse.json
    /opt/superchat-synapse/bin/python examples/public-lab/synapse/ready.py
    install -d -m 0700 -o superchat -g superchat /var/lib/superchat-matrix
    if ! test -f /etc/superchat-matrix.env; then
      (umask 077; printf 'MATRIX_LAB_SECRET=%s\n' "$(openssl rand -hex 32)" > /etc/superchat-matrix.env)
    fi
    test -s /etc/superchat-matrix.env
    test -d node_modules || npm ci --ignore-scripts --no-audit --no-fund
    chown -R root:superchat "$release"
    chmod -R g+rX,o-rwx "$release"
    if test -L "$base/current" && test "$(readlink -f "$base/current")" != "$release"; then
      readlink -f "$base/current" > "$base/previous-matrix"
    fi
    swap_link "$release" "$base/current"
    install -m 0644 ./*.service /etc/systemd/system/
    systemctl daemon-reload
    systemctl enable superchat-matrix superchat-matrix-meteor
    systemctl restart superchat-matrix superchat-matrix-meteor
    ;;
  enable)
    for port in 4191 4192 4193; do
      curl -fsS --max-time 5 "http://127.0.0.1:$port/_matrix/client/versions" >/dev/null
    done
    old=$(readlink -f "$lab/gateway")
    target="$lab/matrix-$rev"
    if test "$old" = "$target"; then exit 0; fi
    original="$old"
    if test -f "$base/original-gateway"; then original=$(cat "$base/original-gateway"); fi
    echo "cf9720372ddcdb50a802aa6224ea4184b310f7aad587e31b714453d43ad73c1d  $original/server.mjs" | sha256sum -c -
    test -d "$target" || cp -a "$original" "$target"
    cp examples/public-lab/edge.mjs "$target/matrix-edge.mjs"
    node --input-type=module - "$original" "$target" "$release" <<'JS'
import { readFileSync,writeFileSync } from 'node:fs'
const [, ,original,target,release]=process.argv
const code=readFileSync(original+'/server.mjs','utf8')
const marker="      if (req.method === 'GET') {"
if (code.split(marker).length!==2) throw Error('Unexpected gateway version')
const route = "      if (/^\\/(?:_synapse\\/|matrix(?:\\/|\\?|$)|_matrix\\/)/.test(req.url)) return await serveMatrix(req, res, defaultEngine);\n"
const intro="import { serveMatrix } from './matrix-edge.mjs';\nprocess.env.MATRIX_LAB_STATIC = "+JSON.stringify(release+'/static')+";\n"
writeFileSync(target+'/server.mjs',intro+code.replace(marker,route+marker))
JS
    node --check "$target/server.mjs"
    node --check "$target/matrix-edge.mjs"
    chown root:superchat "$target/matrix-edge.mjs"
    chmod 0640 "$target/matrix-edge.mjs"
    echo "$original" > "$base/original-gateway"
    echo "$old" > "$base/previous-gateway"
    swap_link "$target" "$lab/gateway"
    trap 'swap_link "$old" "$lab/gateway"; systemctl restart superchat-gateway' ERR
    systemctl restart superchat-gateway
    for port in 8080 8081 8082 8083; do
      curl --retry 6 --retry-delay 1 --retry-connrefused -fsS "http://127.0.0.1:$port/api/config" >/dev/null
      curl -fsS "http://127.0.0.1:$port/matrix/" >/dev/null
      curl -fsS "http://127.0.0.1:$port/_matrix/client/versions" >/dev/null
    done
    trap - ERR
    ;;
  rollback)
    if test "$(readlink -f "$lab/gateway")" = "$lab/matrix-$rev"; then
      swap_link "$(cat "$base/previous-gateway")" "$lab/gateway"
      systemctl restart superchat-gateway
    fi
    if test -s "$base/previous-matrix"; then
      swap_link "$(cat "$base/previous-matrix")" "$base/current"
      install -m 0644 "$base/current/"*.service /etc/systemd/system/
      systemctl daemon-reload
      systemctl restart superchat-matrix superchat-matrix-meteor
    else
      systemctl disable --now superchat-matrix superchat-matrix-meteor
    fi
    ;;
  *) echo 'Choose stage, enable or rollback.' >&2; exit 2;;
esac
