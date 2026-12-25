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

## Verify the deployment

Run these commands from the repository root with Node 24.18. Set `MIEWEB_UI_PATH` to the trusted built UI checkout in [the panel instructions](../superchat/README.md) for the browser checks.

```sh
node examples/public-lab/parity-verify.mjs https://superchat-{hono,fastify,meteor}.os.mieweb.org
node examples/public-lab/public-verify.mjs https://superchat-lab.os.mieweb.org /tmp/lab-check
node examples/public-lab/ui-parity.mjs /tmp/shared-check
```

## Build and operate the preview

The deployment targets the existing lab guest, its loopback databases, four gateway listeners, and the pinned gateway revision in `deploy/build.sh`. The deployment scripts require its systemd service account, Node 24, Meteor's Node 26 runtime and the existing host-managed database environment files. They never publish credentials.

1. On the build machine, run `npm ci`, `npm run check`, then `sh examples/public-lab/meteor/build-linux.sh /absolute/path/to/new-build`. This step needs the Meteor CLI and Docker.
2. With a clean checkout and the UI reference built, run `bash examples/public-lab/deploy/build.sh /absolute/path/to/new-build/bundle /absolute/path/to/matrix-lab.tar.gz`. Publish the bundle and checksum on a GitHub prerelease pinned to the source commit.
3. On the guest, fetch the release asset with `curl --fail --location` from that repository, verify the SHA-256 digest against the build receipt, and extract into a new `/opt/superchat-matrix/releases/<full-commit>` directory. Run `bash activate.sh stage` in that directory. Only loopback services start.
4. Run `node examples/public-lab/parity-verify.mjs http://127.0.0.1:{4191,4192,4193}` in the release. After it passes, run `bash activate.sh enable`. The gateway is copied into a new directory and the existing service restarts with an additional route. Its old application, catalog and databases stay in place.
5. Recheck all public URLs, the original lab and the browser tests. To undo a switch, run `bash activate.sh rollback` from the new release. Preserve the dedicated Matrix SQLite directory, document collections, host settings and previous release.
