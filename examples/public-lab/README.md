# Public SuperChat Matrix lab

Open [the lab](https://superchat-lab.os.mieweb.org/matrix/) or start on
[Hono with SQLite](https://superchat-hono.os.mieweb.org/matrix/),
[Fastify with ChimeraDB](https://superchat-fastify.os.mieweb.org/matrix/) or
[Meteor with MongoDB](https://superchat-meteor.os.mieweb.org/matrix/).
The pre-existing lab stays at the root of each address.

**Use fictional data only.** Anyone with a workspace link can see the other scenarios in that workspace and choose any participant. A role is a test persona. Never enter a real account, medical record or confidential message. The URL fragment is an unlisted workspace capability. Do not log full links.

1. Start with **Coffee after standup**. Riley joined after the edit. The earlier replies are outlined. Compare the original wording and the current question in Revision history.
2. In **Chat tools**, pick another role and backend. Open the invitation in another browser. Edit as Alex, then reconfirm as Sam. Switch backends and compare the same event versions. The backend selector preserves the shared workspace.
3. In **Five replies to review**, use one bulk action. Editing the premise again invalidates the previous confirmation.
4. Use **Compare all** to replay a portable history on the three databases. Export a synthetic chat and import it to allocate fresh event IDs and times. The inspector shows event references. Histories that would change meaning during a v1 replay, including redactions and unknown or offline context, cannot be exported.
5. Open fresh samples to start over without overwriting the shared link. Links expire as new workspaces cycle through 100 slots per originating backend. Each workspace has a 512 KiB history budget. Demo devices live in memory and a reload issues a fresh device after restart.

## How the demo shares rooms

Each request enters the named framework. Its host exchanges a selected fixture role for a device scoped to the workspace and backend. All hosts use the originating workspace's Matrix server name. A device token never appears in a share link. The public gateway exposes only the limited demo operations and strips cookies. Peer calls use a separate secret and loopback listeners.

The creating database orders updates with a conditional write. Peers refresh a local copy when they read or write the shared conversation. Their own storage also handles independent imports and comparison replays. A room requires its originating host to be available. This bridge is specific to the lab. Matrix federation remains disabled. The examples for applications with real logins are separate.

## What a match means

**Compare all** replays the same `superchat/v1` archive independently on each store and compares the normalized actions. It checks who sent, edited or reconfirmed which text. The inspector shows the selected viewer's messages. A match does not verify private notifications, raw event streams or membership timing.

Version 1 stores a sequence. It can flatten a direct reply to the opening message when the intervening replies are unedited. A later edit to an intervening answer can affect the imported copy differently. Use an invitation to test future edits in the same room. Use import to test a separate replay. Export rejects histories it cannot represent safely, including some threaded conversations.

The Matrix lab currently has English controls. The [original lab](https://superchat-lab.os.mieweb.org/) still offers language and direction controls and a way to leave a shared room with a copy.

## Verify the deployment

Run these commands from the repository root with Node 24.18. Set `MIEWEB_UI_PATH` to the trusted built UI checkout in [the panel instructions](../superchat/README.md) for the browser checks.

```sh
# The optional full integration run needs Docker and the pinned sample chats.
SUPERCHAT_SAMPLES="$MIEWEB_UI_PATH/examples/superchat-lab/samples.mjs" sh test/with-document-dbs.sh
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
bash activate.sh stage
```

The pull verifies the checksum before extraction, checks the embedded revision and refuses to replace an existing directory. Staging restarts the two Matrix services on loopback. On an upgrade the existing gateway already points at those services. Wait for the services to become ready, then run the checks below. Enable the gateway only after the checks pass.

```sh
runuser -u superchat -- node examples/public-lab/parity-verify.mjs http://127.0.0.1:{4191,4192,4193}
bash activate.sh enable
```

The gateway restarts with the additional routes. The old application, catalog and databases stay in place. Recheck all public URLs, the original lab and the browser tests. To undo a completed switch, run `bash activate.sh rollback` from the new release. Preserve the dedicated Matrix SQLite directory, document collections, host settings and previous release.
