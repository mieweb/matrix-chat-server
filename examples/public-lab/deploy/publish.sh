#!/bin/bash
# Publish an immutable-by-convention preview tag for a pushed source revision.
set -euo pipefail
bundle=${1:?Supply an absolute path to the Linux x64 Meteor bundle directory}
cd "$(dirname "$0")/../../.."
if [[ -n "$(git status --porcelain)" ]]; then
  echo 'Publish from a clean checkout.' >&2
  exit 1
fi
repo=mieweb/matrix-chat-server
rev=$(git rev-parse HEAD)
tag="os-preview-${rev:0:12}"
bootstrap=$(shasum -a 256 examples/public-lab/deploy/pull.sh | cut -d ' ' -f 1)
test "$(gh api "repos/$repo/commits/$rev" --jq .sha)" = "$rev"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
bash examples/public-lab/deploy/build.sh "$bundle" "$work/matrix-lab.tar.gz"
cd "$work"
test "$(tar -xOf matrix-lab.tar.gz ./REVISION)" = "$rev"
shasum -a 256 matrix-lab.tar.gz > matrix-lab.tar.gz.sha256
digest=$(cut -d ' ' -f 1 matrix-lab.tar.gz.sha256)
cat > notes.md <<NOTES
Synthetic SuperChat lab preview built from $rev for Linux x64.

[Deployment instructions](https://github.com/$repo/blob/$rev/examples/public-lab/README.md)

    $(cat matrix-lab.tar.gz.sha256)
NOTES
gh release create "$tag" matrix-lab.tar.gz matrix-lab.tar.gz.sha256 --repo "$repo" \
  --target "$rev" --prerelease --title "SuperChat Matrix lab · ${rev:0:12}" --notes-file notes.md
cat <<RUN
Run this complete command on the lab guest as root.
(
  set -eu
  script=\$(mktemp)
  trap 'rm -f "\$script"' EXIT
  curl --proto '=https' --fail --silent --show-error --retry 3 --max-time 45 \
    -o "\$script" "https://raw.githubusercontent.com/$repo/$rev/examples/public-lab/deploy/pull.sh"
  echo "$bootstrap  \$script" | sha256sum -c -
  bash "\$script" "$rev" "$digest"
  bash "/opt/superchat-matrix/releases/$rev/activate.sh" deploy
)
RUN
