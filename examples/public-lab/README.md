# Public SuperChat Matrix lab

Open [the lab](https://superchat-lab.os.mieweb.org/matrix/) without signing in. New workspaces use **Matrix federation** by default. A fresh set of rooms can take tens of seconds to prepare. Reopening a shared room skips setup. The original lab stays at the root of each address.

| Start on                                                   | Application database | Matrix room storage               |
| ---------------------------------------------------------- | -------------------- | --------------------------------- |
| [Hono](https://superchat-hono.os.mieweb.org/matrix/)       | SQLite               | Hono's Synapse SQLite database    |
| [Fastify](https://superchat-fastify.os.mieweb.org/matrix/) | MIE ChimeraDB        | Fastify's Synapse SQLite database |
| [Meteor](https://superchat-meteor.os.mieweb.org/matrix/)   | MongoDB              | Meteor's Synapse SQLite database  |

**Use fictional data only.** Anyone with a workspace link can see the other scenarios in that workspace and choose any participant. A role is a test persona. Never enter a real account, medical record or confidential message. The URL fragment is an unlisted workspace capability. Do not log full links.

1. Start with **Coffee after standup**. Riley joined after the edit. The earlier replies are outlined. Compare the original wording and the current question in Revision history.
2. In **Chat tools**, pick another role and backend. Open the invitation in another browser. Edit as Alex, then reconfirm as Sam. Switch backends and compare the same event versions. The backend selector preserves the shared workspace.
3. In **Five replies to review**, use one bulk action. Editing the premise again invalidates the previous confirmation.
4. Use **Compare all** to check whether each homeserver has received the same events. If a remote edit is still in transit, compare again after a few seconds. Open **Inspector** to see the selected role's Matrix ID and revision references.
5. Choose fresh samples to start over. Export and import a chat to replay it in a new workspace with new event IDs and timestamps. Keep the original invitation to continue in the same room.

## How the demo shares rooms

Each application caches the workspace directory in its application database. It can rebuild the directory from Matrix membership and room state. The [three Synapse homeservers](synapse/README.md) exchange signed events over private TLS connections on one guest. They accept federation only from each other. The public gateway exposes a limited set of demo operations, strips cookies and keeps Synapse and application-service credentials private.

The selected app reads history and sync updates through a local Matrix observer. Each role writes through its own homeserver using the package's server-side application-service client. For example, Sam keeps a Meteor Matrix ID even when reading the room through Hono. An edit travels from the author's homeserver to the other peers. The panel refreshes the room and computes which replies need review. The [embedded server](../../README.md) remains a separate option for local rooms with host-managed accounts.

The deployed services set `MATRIX_LAB_PREPARE_SAMPLES=1`. Each app prepares one unclaimed workspace in advance and replaces it after use. A visitor gets a unique set of sample rooms. The app discards unclaimed samples more than one hour old, so a new link has at least 23 hours remaining. Imports always create separate rooms. Requests are queued per application, with up to four admitted at once. If the lab is busy, reopen an existing link or retry after a moment.

**Matrix links expire 24 hours after creation. Expiration does not purge room history, accounts or cached data.** The browser receives a room-scoped, in-memory lab session valid for up to an hour. Reload a valid invitation to start a new session after a restart or expiry. The lab checks each room against a 500-event and 512 KiB budget before accepting a write.

## Test the private bridge

In **Chat tools**, choose **Try the private bridge** or open [`/matrix/?transport=bridge`](https://superchat-lab.os.mieweb.org/matrix/?transport=bridge). **Try Matrix federation** switches back. These links start fresh workspaces. An existing invitation selects its original mode, including older bridge links without a query parameter. A failed Matrix request never switches to the bridge automatically.

In this optional test mode, all three apps use the originating host's embedded server name. The creating database orders writes and the other applications refresh snapshots over authenticated loopback calls. The originating app must stay available. Bridge links expire as new workspaces reuse 100 slots per originating backend. The 512 KiB history budget applies to the whole bridge workspace.

## What a match means

- **Matrix federation** reads the same room from all three homeservers and compares each history with the selected backend's history. It sorts by event ID and checks senders, types, timestamps, content and redaction references, including edits and SuperChat reconfirmations. Concurrent events can arrive in a different order.
- **Private bridge** replays the same `superchat/v1` archive independently on each application database and compares normalized actions. It checks who sent, edited or reconfirmed which text.

Neither check covers private notifications or membership timing. Export rejects redacted messages and missing or stale revision context that the archive cannot reproduce safely.

Version 1 stores a sequence. It can flatten a direct reply to the opening message when the intervening replies are unedited. A later edit to an intervening answer can affect the imported copy differently. Use an invitation to test future edits in the same room. Use import to test a separate replay. Export rejects histories it cannot represent safely, including some threaded conversations.

The Matrix lab currently has English controls. The [original lab](https://superchat-lab.os.mieweb.org/) still offers language and direction controls and a way to leave a shared room with a copy.

## Verify the deployment

Run these commands in Bash from the repository root with Node 24.18. Set `MIEWEB_UI_PATH` to the trusted built UI checkout in [the panel instructions](../superchat/README.md) for the browser checks. The three Node checks use Matrix by default. Prefix each with `MATRIX_TEST_BRIDGE=1` to check the bridge separately.

```sh
# The optional full integration run needs Docker and the pinned sample chats.
SUPERCHAT_SAMPLES="$MIEWEB_UI_PATH/examples/superchat-lab/samples.mjs" sh test/with-document-dbs.sh
# Optional three-homeserver outage and recovery exercise in Docker.
bash examples/public-lab/synapse/local.sh --verify
node examples/public-lab/parity-verify.mjs https://superchat-{hono,fastify,meteor}.os.mieweb.org
node examples/public-lab/public-verify.mjs https://superchat-lab.os.mieweb.org /tmp/lab-check
node examples/public-lab/ui-parity.mjs /tmp/shared-check
```

## Build and operate the preview

The deployment targets the existing lab guest, its loopback databases, four gateway listeners, and the pinned gateway revision in `deploy/build.sh`. The deployment scripts require its systemd service account, Node 24, Meteor's Node 26 runtime and the existing host-managed database environment files. They never publish credentials.

### Publish from the build machine

Use a clean, pushed checkout and a fresh build directory. Set `MIEWEB_UI_PATH` to the built reference above. The build needs the Meteor CLI, Docker and GitHub CLI with release access.

```sh
npm ci
npm run check
build=$(mktemp -d)
sh examples/public-lab/meteor/build-linux.sh "$build/meteor"
bash examples/public-lab/deploy/publish.sh "$build/meteor/bundle"
```

The script publishes the bundle and checksum as a [GitHub prerelease](https://github.com/mieweb/matrix-chat-server/releases) named `os-preview-<first 12 commit characters>`. Keep the full source commit and the SHA-256 printed by the build. Use a new commit for a corrected build. Leave existing releases intact.

### Pull on the Linux guest

Run the printed command from a trusted checkout of the deployment scripts. Only the command, source commit and checksum need to go through Manager. The guest downloads the bundle directly from GitHub over HTTPS. Use the digest from the build receipt, independently of the downloaded file.

```sh
bash examples/public-lab/deploy/pull.sh "$REVISION" "$SHA256"
cd "/opt/superchat-matrix/releases/$REVISION"
bash examples/public-lab/synapse/install.sh
bash activate.sh stage
```

The pull verifies the checksum before extraction, checks the embedded revision and refuses to replace an existing directory. Run the [Synapse installer](synapse/README.md#install-on-the-established-lab-guest) as root before staging. It starts or restarts the three homeservers and checks readiness. Both application services read `MATRIX_HOMESERVERS` from their systemd configuration, pointing to the private `/etc/superchat-synapse.json` file.

Staging restarts the two application services on loopback. On an upgrade the existing gateway already points at those services. Wait for the services to become ready, then run the checks below. Enable the gateway only after the checks pass.

```sh
runuser -u superchat -- node examples/public-lab/parity-verify.mjs http://127.0.0.1:{4191,4192,4193}
runuser -u superchat -- env MATRIX_TEST_BRIDGE=1 node examples/public-lab/parity-verify.mjs http://127.0.0.1:{4191,4192,4193}
bash activate.sh enable
```

The gateway restarts with the additional routes. The old application, catalog and databases stay in place. Recheck all public URLs, the original lab and the browser tests. To undo a completed application switch, run `bash activate.sh rollback` from the new release. Synapse has a separate lifecycle. Preserve `/var/lib/superchat-synapse`, `/etc/superchat-synapse.json`, the application databases, host settings and previous release.
