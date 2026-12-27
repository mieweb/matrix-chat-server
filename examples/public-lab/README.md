# Public SuperChat Matrix lab

Open [the lab](https://superchat-lab.os.mieweb.org/matrix/) without signing in. New workspaces use **Matrix federation** by default. A fresh set of rooms can take a minute or more to prepare when several people arrive together. Reopening a shared room skips setup. The original lab stays at the root of each address.

This release displays **Native Matrix · TypeScript** in Chat tools. The previous release displays **Matrix federation** with a Synapse description. Check the label and compare all three servers before treating a public link as proof of a deployment.

| Start on                                                   | Room history and delivery queue | Private server name         |
| ---------------------------------------------------------- | ------------------------------- | --------------------------- |
| [Hono](https://superchat-hono.os.mieweb.org/matrix/)       | SQLite                          | `hono.native.test:19441`    |
| [Fastify](https://superchat-fastify.os.mieweb.org/matrix/) | MIE ChimeraDB                   | `fastify.native.test:19442` |
| [Meteor](https://superchat-meteor.os.mieweb.org/matrix/)   | MongoDB                         | `meteor.native.test:19443`  |

**Use fictional data only.** Anyone with a workspace link can see the other scenarios in that workspace and choose any participant. A role is a test persona. Never enter a real account, medical record or confidential message. The URL fragment is an unlisted workspace capability. Do not log full links.

1. Start with **Coffee after standup**. Riley first replied after the edit. The earlier replies are outlined. Compare the original wording and the current question in Revision history.
2. In **Chat tools**, pick another role and backend. Open the invitation in another browser. Edit as Alex, then reconfirm as Sam. Switch backends and compare the same event versions. The backend selector preserves the shared workspace.
3. In **Five replies to review**, use one bulk action. Editing the premise again invalidates the previous confirmation.
4. Use **Compare all** to check whether each homeserver has received the same events. If a remote edit is still in transit, compare again after a few seconds. Open **Inspector** to see the selected role's Matrix ID and revision references.
5. Choose fresh samples to start over. Export and import a chat to replay it in a new workspace with new event IDs and timestamps. Keep the original invitation to continue in the same room.

## Simulate a network partition

Start with **Coffee after standup** in [Fastify](https://superchat-fastify.os.mieweb.org/matrix/?as=alex). Choose **Tools → Copy invitation** twice, selecting Sam on Meteor and Jordan on Hono. Open the invitations in separate tabs. All three tabs must use the same workspace. Anyone with its invitation can change the simulation for **all scenarios in that workspace**. Other workspaces continue normally.

1. As Alex on Fastify, edit the question to “Want to grab coffee at ten tomorrow?” Check that Sam and Jordan see the change.
2. Open **Tools → Network simulation** and select **Meteor** in the diagram. Hono and Fastify can still communicate. Sam can still write locally on Meteor.
3. Have Alex change the question to “Can you cover my entire shift tomorrow?” Have Jordan reply to the new wording. In Sam’s tab, reconfirm the old answer and send “I can pick you up at ten.”
4. Inspect the queued deliveries in **Network simulation**. Run **Compare all** from Fastify. Meteor should differ. Compare is a snapshot, so repeat it after each change.
5. Select **Restore network** from any tab. Wait for zero queued deliveries, then compare again. All three histories should match. Both of Sam’s replies should need review. Jordan’s new answer should stay current. As Sam, use **Reconfirm all (2)** and check the other two tabs.

Select any single server to isolate it, **Disconnect all** for three independent conversations, or **Simulate latency** to add three seconds per incoming Matrix transaction. Each selection replaces the previous mode. Links reopen automatically after ten minutes, even if the browser closes. A queued delivery counts one event for one destination. Sending to two disconnected peers adds two deliveries.

The browser stays connected to the selected app. If the role writes through a different app across a broken link, the conversation becomes read-only and offers a link back to the role’s home server. The [simulation protocol](native/README.md#network-simulation) keeps diagnostic reads available during the exercise.

### Recover an edit with empty delivery queues

1. Open **Coffee after standup** as Alex on Fastify and invite Sam on Meteor and Jordan on Hono. With all links open and queues empty, use **Tools → Network simulation → Missing history → Simulate lost delivery**.
2. As Alex, edit the question once. Jordan should see the edit while Sam still sees the earlier wording. Wait for **Meteor missed one delivery** and zero queued deliveries. Avoid sending another message, since a later event can trigger automatic recovery.
3. Select **Restore network**, then **Compare all**. Meteor should still be different. The sender already received an acknowledgement.
4. Under **Missing history**, choose **Repair history**. Check that one event was recovered, Sam sees the edit, and earlier replies need review. **Compare all** should now match. A second repair should add zero events.

This exercise uses a disposable copy of Meteor’s room store for one incoming delivery. The original event stays on the sender and the other peer. [How recovery works](native/README.md#missing-history).

## Try dynamic membership

Open **Tools → Room membership** in a native workspace with all links restored. Anyone with that workspace invitation can operate the demonstration from any of the three backends. Use **Create test room** to create a separate room on Fastify. Alex invites Jordan on Hono as the observer. This room has its own message store and delivery queue within each application database. Your sample conversation stays unchanged.

1. Choose **Invite Sam**. Meteor now holds a signed invitation. Sam cannot read history yet.
2. Choose **Join as Sam**. Meteor signs the join and retrieves verified history. All three hosts must report the same membership event.
3. Choose **Leave as Sam**, then invite and join again. Choose **Remove Sam**. Both remaining hosts must agree on the change and Meteor must deny Sam access.
4. Invite Sam back and join again. Select **Run leave and removal together**. Sam leaves on Meteor while Alex removes Sam on Fastify. Neither sees the other change until both decisions are signed. Hono receives the departure first. Fastify already has the removal. The panel shows the winner only after both report the same event ID and Meteor denies Sam access. See [state resolution](../../docs/dynamic-membership.md#resolve-a-split).
5. Use a fresh workspace to start over. The shared status panel follows the latest verified step. The same test can be run with [three browser sessions](membership-verify.mjs).

The [native membership API](../../docs/dynamic-membership.md) lets applications invite users on configured partner servers. The lab restricts the exercise to test roles on its three pinned servers. No participant can supply an arbitrary destination or change an existing sample's membership.

## How the demo shares rooms

All three applications run [the packed TypeScript homeserver](native/README.md) with their own keys, application sessions, history and delivery queues. The host provisions fixed room membership. Each participant writes through their owning application. For example, Sam keeps a Meteor Matrix ID even when reading through Hono. A signed Matrix transaction carries the new event from Meteor directly to Fastify and Hono. Each server independently verifies and persists it. All three peer endpoints stay on the guest's loopback network. The gateway exposes a limited set of demo operations.

**Old invitations.** Rooms from the previous Synapse preview have separate identities and histories. Import a previously exported synthetic chat to start a new native room. Replay assigns new IDs and timestamps. Old links display a fresh-start action. The [rollback procedure](deploy/README.md#operations) preserves the previous release and its stores.

The public guest creates fresh samples on demand. This lets each application finish starting before any sample needs its peers. Each visitor gets a unique set of rooms. Setup finishes one room at a time within each workspace, with all three apps installing that room in parallel. Imports always create separate rooms. Requests are queued per application, with up to four admitted at once. Reopening a shared invitation skips sample preparation.

Hosts with capacity for background work can set `MATRIX_LAB_PREPARE_SAMPLES=1`. Each such app prepares one unclaimed workspace in advance and replaces it after use. It discards unclaimed samples more than one hour old, so a new link has at least 23 hours remaining.

The browser opts in to asynchronous preparation with `Prefer: respond-async` on a new native `POST /matrix/api/open` or `POST /matrix/api/import`. A ready workspace returns immediately. After four seconds the server can return HTTP 202 with an opaque `pending` value and a two-second retry interval. Post only `{"pending":"<value>"}` to the same endpoint on the same host with the same header to collect the result. Polls do not consume creation credits. Never repeat the original request while it is pending. Completion consumes the token. A restart or five-minute expiry discards it. Keep tokens out of logs and URLs. Existing invitations, the optional bridge and clients without the preference use synchronous responses.

**Matrix links expire 24 hours after creation. Expiration does not purge room history, accounts or cached data.** The browser receives a room-scoped, in-memory lab session valid for up to an hour. Reload a valid invitation to start a new session after a restart or expiry. A workspace divides its 500-event budget equally among rooms. Each room also has a 512 KiB timeline limit.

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
# Native three-host outage and recovery exercise with Meteor and Docker.
SUPERCHAT_SAMPLES="$MIEWEB_UI_PATH/examples/superchat-lab/samples.mjs" sh test/with-document-dbs.sh --native-three
# Optional independent interoperability exercise only.
bash test/interop/synapse.sh
node examples/public-lab/parity-verify.mjs https://superchat-{hono,fastify,meteor}.os.mieweb.org
node examples/public-lab/public-verify.mjs https://superchat-lab.os.mieweb.org /tmp/lab-check
node examples/public-lab/ui-parity.mjs /tmp/shared-check
# Native only. Creates one temporary workspace and restores links on exit.
node examples/public-lab/network-verify.mjs /tmp/network-check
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

Run the command printed by the publisher as root on the existing lab guest. Only the command, source commit and checksums travel through Manager. The guest retrieves the pull script and archive from GitHub over HTTPS, checks both digests and verifies the embedded revision. It refuses to overwrite an existing release.

The verified release runs `bash activate.sh deploy`. It checks each native listener and both of its peers, switches the gateway, disables the previous Synapse services and repeats a complete cross-server conversation with those services stopped. A failed cutover triggers rollback. See [guest checks and rollback](deploy/README.md) before starting. Repeat the four public URL checks and the browser tests after the local checks succeed.
