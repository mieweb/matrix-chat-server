#!/bin/bash
# Run from a verified, extracted release on the established SuperChat lab guest.
set -euo pipefail
cd "$(dirname "$0")"
release=$PWD
base=/opt/superchat-matrix
config=/etc/superchat-native
legacy=(superchat-synapse@{hono,fastify,meteor}.service)
lab=/opt/superchat
rev=$(cat REVISION)
test "$release" = "$base/releases/$rev"
test "$(cat "$lab/REVISION")" = "$(cat UI_REVISION)"
swap_link() {
  ln -s "$1" "$2.new.$$"
  mv -Tf "$2.new.$$" "$2"
}
verify_native() {
  for port in 4191 4192 4193; do
    curl --retry 45 --retry-delay 1 --retry-connrefused --max-time 5 \
      -fsS "http://127.0.0.1:$port/_matrix/client/versions" >/dev/null
  done
  runuser -u superchat -- env MATRIX_NATIVE_CONFIG="$config" node examples/public-lab/deploy/ready.mjs
}
case "${1:-}" in
  deploy)
    # Failure before the symlink switch leaves the previous release running.
    trap 'if test "$(readlink -f "$base/current")" = "$release"; then bash activate.sh rollback; fi' ERR
    bash activate.sh stage
    bash activate.sh enable
    runuser -u superchat -- node examples/public-lab/parity-verify.mjs http://127.0.0.1:{4191,4192,4193}
    trap - ERR
    echo "Verified native Matrix release $rev"
    ;;
  stage)
    # An incomplete or missing signing store must never silently create a
    # replacement identity on upgrade. Save this receipt outside the release.
    if test -e "$base/native-pins.sha256"; then
      sha256sum -c "$base/native-pins.sha256"
    elif test -f "$base/current/examples/public-lab/native/config.mjs"; then
      echo "Missing native signing pin receipt" >&2
      exit 1
    fi
    if test -f "$base/current/examples/public-lab/native/config.mjs"; then
      touch "$config/identity-bound"
    fi
    node examples/public-lab/native/config.mjs "$config" 19441
    chown -R root:superchat "$config"
    chmod 0750 "$config"
    chmod 0640 "$config"/*
    sha256sum "$config/peers.json" > "$base/native-pins.sha256.new"
    mv -f "$base/native-pins.sha256.new" "$base/native-pins.sha256"
    install -d -m 0700 -o superchat -g superchat /var/lib/superchat-matrix
    if ! test -f /etc/superchat-matrix.env; then
      (umask 077; printf 'MATRIX_LAB_SECRET=%s\n' "$(openssl rand -hex 32)" > /etc/superchat-matrix.env)
    fi
    test -s /etc/superchat-matrix.env
    test -d node_modules || npm ci --ignore-scripts --no-audit --no-fund
    chown -R root:superchat "$release"
    chmod -R g+rX,o-rwx "$release"
    if test "$(readlink -f "$base/current")" != "$release"; then
      : > "$base/previous-matrix"
      if test -L "$base/current"; then readlink -f "$base/current" > "$base/previous-matrix"; fi
      : > "$base/previous-synapse"
      for unit in "${legacy[@]}"; do
        if systemctl is-enabled --quiet "$unit" 2>/dev/null; then
          echo "enable $unit" >> "$base/previous-synapse"
        fi
        if systemctl is-active --quiet "$unit"; then
          echo "start $unit" >> "$base/previous-synapse"
        fi
      done
    fi
    swap_link "$release" "$base/current"
    install -m 0644 ./*.service /etc/systemd/system/
    systemctl daemon-reload
    systemctl enable superchat-matrix superchat-matrix-meteor
    systemctl restart superchat-matrix superchat-matrix-meteor
    verify_native
    # Only a freshly provisioned installation may create database bindings.
    touch "$config/identity-bound"
    ;;
  enable)
    test "$(readlink -f "$base/current")" = "$release"
    verify_native
    old=$(readlink -f "$lab/gateway")
    target="$lab/matrix-$rev"
    if test "$old" != "$target"; then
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
    fi
    for port in 8080 8081 8082 8083; do
      curl --retry 6 --retry-delay 1 --retry-connrefused -fsS "http://127.0.0.1:$port/api/config" >/dev/null
      curl -fsS "http://127.0.0.1:$port/matrix/" >/dev/null
      curl -fsS "http://127.0.0.1:$port/_matrix/client/versions" >/dev/null
    done
    trap - ERR
    # Stop only the former lab services, preserving their databases for
    # explicit rollback. A new native installation never needs these units.
    if test -f /etc/systemd/system/superchat-synapse@.service; then
      systemctl disable --now "${legacy[@]}"
    fi
    for unit in "${legacy[@]}"; do
      if systemctl is-active --quiet "$unit"; then echo "Unexpected active $unit" >&2; exit 1; fi
    done
    verify_native
    ;;
  rollback)
    test "$(readlink -f "$base/current")" = "$release"
    if test -s "$base/previous-synapse"; then
      while read -r action unit; do systemctl "$action" "$unit"; done < "$base/previous-synapse"
    fi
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
  *) echo 'Choose deploy, stage, enable or rollback.' >&2; exit 2;;
esac
