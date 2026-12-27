# SuperChat on a local Matrix server

This loopback example uses the existing SuperChat panel from a trusted, built
[mieweb/ui checkout](https://github.com/mieweb/ui/tree/20bf36ed22abf67d224ba0e071805d79fe25aa0e).
Use synthetic data only. Anyone with local access can select a test role.
The demo creates five invite-only, unencrypted rooms in memory. Federation is off.
Restart the process for a fresh set of rooms.

## Run

Use Node 24.18 or newer. In the UI checkout, run `pnpm install --frozen-lockfile`
and `pnpm build`. From the root of this server checkout run the following.

```sh
npm ci
npm run build
export MIEWEB_UI_PATH=/absolute/path/to/ui
node examples/superchat/server.mjs
```

Open [127.0.0.1:4178](http://127.0.0.1:4178/) in two tabs. Copy the address
after selecting a scenario to open that room in another local tab. The URL
identifies the room only while this demo is running. Each tab remembers its
own synthetic role. Set `PORT` to change the port. Select Sam in one tab and Alex in the other. In **Five replies to
review**, reconfirm all five replies as Sam, then edit the question as Alex.
Both tabs should show five replies requiring review again. In **Offline reply**,
start typing as Sam before Alex edits. Send after the edit to see which version
the reply refers to. On a phone, tap the history icon to inspect timestamps.

The [demo host](server.mjs) loads the UI checkout's built panel, CSS, synthetic
samples and build dependencies. It builds browser code in memory. Keep that
checkout separate and respect its license. No UI source or bundles ship here.

## Verify

Install Chromium with `pnpm exec playwright install chromium` in the UI checkout.
With the same environment, run the following from the server checkout.

```sh
node examples/superchat/verify.mjs /tmp/superchat-proof
```

The verifier starts a fresh server on an ephemeral loopback port. It checks two
isolated Chromium contexts, the late joiner, a real network disconnect during
composition, bulk review, stale and foreign confirmations, missing context,
redaction, loss of access and a second reader after reload. Omit the output
directory to skip screenshots and the synthetic event ID manifest.

## How it works

The [client](client.mjs) exchanges a fixture role for a temporary device token
held in memory. It uses the server’s Fastify Matrix routes for paginated
history, `/sync`, text sends, `m.replace` edits, redaction and reconfirmation.
The [panel host](main.jsx) captures the opening question’s revision when a
draft starts. Editing a reply captures its context when the editor opens.
Controls next to the timestamp show the [event projection](../../src/revisions.ts) so a missing
reference stays unknown even when a timestamp looks plausible.

The client rereads authorized history on sync and discards its projection on
redaction, visibility reset or membership loss. Redacting an original hides the
whole message in the panel. Matrix edits are separate events. The demo has no
persistent outbox, attachment handling or push delivery. The verifier also exchanges messages in both directions between the panel and
the unmodified Matrix JS SDK running `startClient()`. It checks that the SDK’s
plain text has unknown context and compares the reply’s event ID in the SDK
timeline with the panel’s history. See `panel-sdk.png` in the output directory. For independent discovery
and token login, see the [HTTPS test](../../docs/client-interop.md).
