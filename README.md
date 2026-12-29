# [![Matrix Chat Server](assets/matrix-chat-server.webp)](https://cdn.jsdelivr.net/gh/mieweb/matrix-chat-server@69a98c2112fedebaa5c4c5fe2da6325f62f7986c/walkthrough/matrix-chat-server.mp4)

**[Watch the 1:42 demo](https://cdn.jsdelivr.net/gh/mieweb/matrix-chat-server@69a98c2112fedebaa5c4c5fe2da6325f62f7986c/walkthrough/matrix-chat-server.mp4)** · **[Open the SuperChat sandbox](https://superchat-lab.os.mieweb.org/matrix/)** · [Read the transcript](docs/walkthrough.md)

**Embed federated chat in your TypeScript or JavaScript app.** Suppose your team works with a design studio. Each team uses its own app, accounts and database. With Matrix Chat Server embedded in both apps, you can share a project room while keeping staff discussions and invoices private.

[See the Fastify example](#run-the-fastify-example) · [Connect two servers](#embed-the-server-and-enable-federation)

## Try it now

**Catch a bait and switch.** In the [sandbox](https://superchat-lab.os.mieweb.org/matrix/), Sam said yes to coffee. The question now asks for help faking a medical emergency. Open **Edited** to see what Sam actually read. [Change the question on Fastify and reconfirm on Meteor](#what-did-sam-say-yes-to), then compare all three servers. No sign-in required. Use fictional messages only.

**See what SuperChat can render.** [Watch the café assistant](https://cdn.jsdelivr.net/gh/mieweb/matrix-chat-server@69a98c2112fedebaa5c4c5fe2da6325f62f7986c/walkthrough/matrix-chat-server.mp4#t=48) in a separate UI example. SuperChat groups the calls under **Used 2 tools**. Open that row to see the sample order and brewing rate. Markdown, a typeset equation and a Mermaid diagram explain why 18 cups take six minutes.

**Run a private room on your computer.** [Watch the launcher](https://cdn.jsdelivr.net/gh/mieweb/matrix-chat-server@69a98c2112fedebaa5c4c5fe2da6325f62f7986c/walkthrough/matrix-chat-server.mp4#t=66) open SuperChat and store the conversation locally in SQLite.

> **Preview** · Until `mxchat` is published on npm, [install it locally](https://github.com/mieweb/matrix-chat-server/blob/85352673818cba0617d9d6063467765e84289356/docs/launcher.md#take-the-room-offline) and run this command from the install directory.

```sh
npx mxchat --anon
```

Choose a display name and start chatting. By default the room is reachable only on this computer. To verify the people who sign in, [configure OpenID Connect (OIDC)](https://github.com/mieweb/matrix-chat-server/blob/85352673818cba0617d9d6063467765e84289356/docs/launcher-oidc.md) in a separate profile.

<details>
<summary>Invite a browser guest or share a room with another server</summary>

A [browser guest](https://github.com/mieweb/matrix-chat-server/blob/85352673818cba0617d9d6063467765e84289356/docs/launcher.md#invite-a-browser-on-your-lan) connects to your server and follows its sign-in policy. A [federated partner](https://github.com/mieweb/matrix-chat-server/blob/85352673818cba0617d9d6063467765e84289356/docs/launcher-pairing.md) runs a separate server and receives a copy of the shared room’s history. Local rooms stay on their original server.

Anonymous mode accepts a chosen name. OIDC verifies the account through an identity provider. Both modes use signed Matrix events. Each server sets its own sign-in policy, so every participating server must require OIDC if everyone in the room needs a verified identity.

To try a shared room on a private network, install the preview on both computers. Start a new shared room separately from the local room above.

1. **Alice starts the room** on her computer.

   ```sh
   npx mxchat invite --anon --room design
   ```

   Alice chooses a name in SuperChat. If prompted, she enters her terminal code under **Room members → Connect terminal**. She keeps the server running and **privately sends Bob the printed `mxchat://join#…` invitation**. It expires in five minutes.

2. **Bob joins** from his computer.

   ```sh
   npx mxchat join --anon
   ```

   Bob chooses a name, connects his own terminal if prompted and pastes Alice’s invitation at the prompt. He checks the room and address, types `send`, then types `allow` only if he trusts Alice to introduce his server to current and future members of this room.

3. **Both verify the connection.** Alice and Bob compare all eight fingerprint groups in person or on a trusted call. If they match, both type `yes`. When they see `Linked`, they open `#design`. Each computer keeps a copy of the room’s full history.

Alice asks “Coffee after standup?” Bob replies “Yes!” Alice edits the question to “Coffee at 6 a.m.?” Bob can open **Edited** and choose **Reconfirm**. Alice sees his confirmation on her computer.

[Invite a third person or join another room](https://github.com/mieweb/matrix-chat-server/blob/85352673818cba0617d9d6063467765e84289356/docs/launcher-pairing.md#add-a-third-person-and-a-second-room)

</details>

## What is Matrix Chat Server?

**SuperChat displays the conversation. Matrix Chat Server hosts it.** You can embed either one in your application or use them together.

[**SuperChat**](https://github.com/mieweb/ui/tree/20bf36ed22abf67d224ba0e071805d79fe25aa0e/src/components/SuperChat) is a React component in `@mieweb/ui` for conversations between people and AI agents. Your app supplies the tools. SuperChat can [show approval controls and group completed calls](https://github.com/mieweb/ui/blob/20bf36ed22abf67d224ba0e071805d79fe25aa0e/src/components/SuperChat/README.md#tool-calls--thinking) into one expandable line. Users can inspect the inputs and results. A teammate can reply with a video or a voice note. The same thread can include Markdown, code, tables, images and interactive widgets. [Optional plugins](https://github.com/mieweb/ui/blob/20bf36ed22abf67d224ba0e071805d79fe25aa0e/src/components/SuperChat/README.md#rich-markdown-plugins) render math with KaTeX and diagrams with Mermaid.

**Matrix Chat Server** is the TypeScript backend in this repository. Embed it to give your application the core functions of a Matrix homeserver. Your app keeps its own accounts, HTTP server and database. The library manages room membership, stores messages and edits as events, and keeps participants’ devices in sync.

**Rooms stay local by default.** Enable [Matrix federation](https://spec.matrix.org/latest/server-server-api/) to let people on different servers talk in selected rooms. For example, a company and a design agency can share a project room while keeping their internal discussions private. Each server stores its own copy of the shared history.

Use the built-in [Fastify plugin](#run-the-fastify-example) or pass web requests to `chat.handle(request)`, as the [Hono](docs/hono.md) and [Meteor](examples/meteor/README.md) examples do. Express needs an adapter to translate its requests and responses. A [serverless deployment](docs/hono.md#serverless-limits) needs a compatible Node.js runtime, durable storage and a way to schedule pending deliveries.

The current server pilot supports text messages, edits and reconfirmations. The [Pulse Chat proposal](#where-pulse-chat-fits) would let people watch a conversation as a video feed and reply at a specific frame.

## What did Sam say yes to?

**[Open the SuperChat sandbox](https://superchat-lab.os.mieweb.org/matrix/)** · [Hono + SQLite](https://superchat-hono.os.mieweb.org/matrix/) · [Fastify + MIE ChimeraDB](https://superchat-fastify.os.mieweb.org/matrix/) · [Meteor + MongoDB](https://superchat-meteor.os.mieweb.org/matrix/)

**No sign-in required. Use fictional data only.** Each sandbox starts a fresh workspace, which can take a few minutes to load. Anyone with an invitation can see every scenario and play any role. The link expires after 24 hours, but the history remains.

Alex asks the team to grab coffee after standup. Sam replies “Absolutely, I’m in!” Then Alex edits the question to ask for help faking a medical emergency. Riley opens the thread and wonders what Sam agreed to.

1. Open the sandbox as **Sam**. In **Coffee after standup**, check **Revision history** for the original question and both timestamps. On a phone, tap **Edited**. Sam’s reply says **Needs review**. Riley’s reply stays current because Riley saw the edited question.
2. In **Tools**, choose **Alex** on **Fastify** and select **Copy invitation**. Open the invitation in a second tab to join the same room.
3. As Alex, change the question to “Want to reschedule coffee for tomorrow morning?” In Sam’s tab, switch **Backend** to **Meteor** and select **Reconfirm** beside Sam’s reply. Watch **Reconfirmed** appear in Alex’s tab.

Use **Tools → Compare all** to check that all three servers received the same events. The [lab guide](examples/public-lab/README.md) also shows how to [disconnect a server](examples/public-lab/README.md#simulate-a-network-partition), import and export a chat, or [compare the private bridge](https://superchat-lab.os.mieweb.org/matrix/?transport=bridge).

## How the projects fit together

When Sam starts a reply in the sandbox, the app records which version of the question was on screen. Matrix Chat Server stores that reference with the reply and sends it to the other servers in the room. These [SuperChat extensions to Matrix](docs/superchat-events.md) let each app show the same review status, even when an edit arrives late. If Alex edits the question again, Sam’s reply needs another review.

| Project                                                                                                                       | What it does                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [SuperChat in mieweb/ui](https://github.com/mieweb/ui/tree/20bf36ed22abf67d224ba0e071805d79fe25aa0e/src/components/SuperChat) | Renders the conversation, revision history and review controls. Only the reply’s author can reconfirm it. |
| [Matrix Chat Server](docs/compatibility.md)                                                                                   | Checks room membership, stores events and synchronizes room history across servers.                       |
| [Pulse Camera](https://github.com/mieweb/pulse)                                                                               | Records and edits video. A viewer can start a video reply from a paused frame.                            |
| [Pulse Desktop](https://github.com/mieweb/pulse-desktop)                                                                      | Captures a screen or a selected region for a Pulse.                                                       |
| [PulseVault](https://github.com/mieweb/pulsevault)                                                                            | Lets an organization store and serve the video files on its own infrastructure.                           |

### Where Pulse Chat fits

Imagine watching a screen recording from Pulse Desktop in a video feed. At 0:12, you pause, circle a detail and record a spoken reply in Pulse Camera. In the [proposed Pulse Chat experience](https://github.com/mieweb/pulse/blob/79bf983d3f05b68203240e9a85874e3bface90f9/docs/pulse-chat.md), the next viewer could hear your comment while the picture holds, then watch the demo resume from that frame.

SuperChat would show the thread. Matrix would carry the reply and a reference to that exact publication and frame. Pulse would fetch the video from PulseVault under the Vault’s access rules.

Forwarding a clip to another room would start a new conversation without sharing the original thread or editable project. [Pulse #473](https://github.com/mieweb/pulse/issues/473) tracks the player and editor work, which can run independently of Matrix.

## Embed the server and enable federation

`@mieweb/matrix-chat-server` is an unpublished TypeScript pilot. Your application authenticates users and exchanges a trusted session for a Matrix device token. Client-created rooms stay local. A host can approve a shared room with a fixed roster or [invite new members over federation](docs/dynamic-membership.md).

The three sandbox hosts use [native TypeScript federation](docs/native-federation.md) and signed Matrix room version 11 events. Synapse runs only in [isolated interoperability tests](test/interop/fixture/README.md). See the [federation test results](https://github.com/mieweb/matrix-chat-server/issues/17) and [pilot release checklist](https://github.com/mieweb/matrix-chat-server/issues/28).

After `npm ci`, run `sh test/with-document-dbs.sh --native` to [share a room between two Fastify applications](docs/native-federation.md#share-a-room-between-two-applications) using MIE ChimeraDB. The test covers signing keys, public profiles, per-device delivery and [missing history recovery](docs/native-federation.md#recover-missing-history).

Before upgrading, [pin the address of each private peer](docs/network-policy.md) and review [federation request limits, signing keys and offline restore](docs/federation-security.md).

## Host and join SuperChat rooms with mxchat

[Build the private launcher](docs/launcher.md) with Node 24 or later. Run `mxchat --anon` to chat on this computer. To share a room across two computers, [run the pilot with npx](docs/launcher.md#run-with-npx) or use the installed commands below. Each person chooses a name in SuperChat and, if prompted, enters their own terminal code under **Room members → Connect terminal**.

- **Alice** runs `mxchat invite --anon --room design`. She sends Bob the printed `mxchat://join#…` invitation privately. The command creates an invitation without contacting Bob.
- **Bob** runs `mxchat join --anon` and pastes Alice’s invitation within five minutes. He reviews the [room permissions](docs/launcher-pairing.md#invite-someone-to-keep-a-local-copy) before typing `send` and `allow`.
- **Both** compare all eight fingerprint groups over a trusted call before typing `yes`. Each computer keeps a copy of the shared history.

For [a third person or a second room](docs/launcher-pairing.md#add-a-third-person-and-a-second-room), leave each server running. Alice runs `mxchat invite --room design` again in another terminal for each new guest. Bob can run `mxchat join` to accept another room’s invitation. Each profile uses one SQLite database at `~/.mxchat/chat.sqlite`. Use `--data-dir PATH` to choose another profile.

## Run the Fastify example

With Node 24, run `npm ci`, `npm run check` and `npm run example`. Visit [the original health route](http://127.0.0.1:3000/health) and [the version endpoint](http://127.0.0.1:3000/_matrix/client/versions). The example binds to loopback and prints the verified Matrix user ID. It keeps the token private.

```ts
import { createMatrixServer, createMemoryStorage } from '@mieweb/matrix-chat-server'

const chat = createMatrixServer({
  serverName: 'hospital.example.org',
  storage: createMemoryStorage(),
  federation: false,
  identity: {
    authenticate: (session: AppSession) => accounts.verify(session),
    isActive: (id) => accounts.isEnabled(id),
  },
})
await app.register(chat.fastify())
```

Supply your own session type and account functions. Return `{ id }` from a trusted lookup, or `null` on failure. Select an immutable, unique local ID. After your application authenticates someone, call `chat.exchange(session)` on the server and give that user's device its own credentials over HTTPS. Never let the request choose the sender. Keep tokens out of application and reverse proxy logs.

See the [working example](examples/fastify/server.mjs), [compatibility and baseline](docs/compatibility.md) and [implementation checklist](https://github.com/mieweb/matrix-chat-server/issues/1).

## Account lifecycle

For an independent client, provide `identity.consumeLoginToken(ticket)`. Atomically consume a short-lived single-use ticket created by your host and return the verified application session. The package then offers [Matrix token login](https://spec.matrix.org/v1.20/client-server-api/#token-based-login). An app session, one-use ticket and device bearer token have distinct purposes. Do not send an app cookie as a Matrix access token.

Each exchange creates a fresh device and a one-hour token. The store keeps a digest of the token as the lookup key. Logout invalidates just that device. `identity.isActive(id)` must reflect the host's current account status. On account disablement, block login first and call `await chat.revokeUser(id)` before re-enabling access. For permanent deletion use `await chat.revokeUser(id, { retire: true })` and retain the tombstone. Never recycle local IDs. Use separate storage namespaces per installation.

## Try a private room

See [the Fastify and MIE ChimeraDB mount](examples/fastify/chimera.mjs) and [storage configuration](docs/storage.md). The host supplies a dedicated database. Pass an optional `identity.authorize(localId, { method, path })` callback to constrain local-room access further. Paths contain decoded segments after `/_matrix/client/v3/`. Deny the room's `GET rooms/{id}/messages` path to hide it in sync and joined-room lists too. Membership checks still apply.

1. Exchange two authenticated sessions for device credentials. Use `Authorization: Bearer <access_token>` for each client's requests and `Content-Type: application/json` for writes.
2. As Alice, POST `/_matrix/client/v3/createRoom` with `{"invite":["@sam:hospital.example.org"]}`. Sam can see the invitation through GET `/_matrix/client/v3/sync`. Only joined members can read shared history.
3. As Sam, POST `/_matrix/client/v3/join/{roomId}` with `{}`, then PUT `/_matrix/client/v3/rooms/{roomId}/send/m.room.message/txn-1` with `{"msgtype":"m.text","body":"Yes"}`. Encode each path parameter separately. Reuse the transaction ID only to retry the same send.
4. As Alice, resume sync with `?since={next_batch}&timeout=10000`. Save the new cursor after applying the complete batch. Use the timeline's `prev_batch` with `/rooms/{roomId}/messages?dir=b&from={prev_batch}` for earlier events.

The [event storage adapter](docs/storage.md#per-event-storage) stores events separately in SQLite, MongoDB or MIE ChimeraDB. New native lab workspaces and the Fastify example use it. An existing installation can keep its original 8 MiB document or convert it offline. Room reads and message sends can load one room. Sync and some federation operations still read all rooms in the storage namespace. Use synthetic data and size the pilot accordingly.

## Preserve reply context

Import the browser-safe helpers from `@mieweb/matrix-chat-server/revisions`. Capture the event IDs visible at the start of composition. Use the exact reviewed versions on confirmation, including bulk actions. See [SuperChat event semantics](docs/superchat-events.md) and the [synthetic import and export example](examples/replay/README.md).

## Check an independent Matrix client

Use Node 24.5 or later and OpenSSL 3 for the [HTTPS interoperability test](docs/client-interop.md). The unmodified Matrix JavaScript SDK can join local rooms, exchange text with SuperChat during continuous sync and resume a device from a saved cursor. The host must be configured explicitly. The SDK’s strict automatic discovery rejects the empty version list. Element remains unverified.

## Mount on Hono

The [Hono example](docs/hono.md) exchanges an existing authenticated request context and stores Matrix events in SQLite. The host controls persistence and scheduling. A serverless instance needs durable storage and a separate way to run pending deliveries.

## Mount on Meteor

The [Meteor example](examples/meteor/README.md) uses Meteor Accounts, a private MongoDB collection and the existing WebApp listener. Its disposable smoke test installs the same packed npm library and exchanges a verified DDP session for a Matrix device.

## Try SuperChat

[Run the local panel](examples/superchat/README.md) with a built UI checkout, then open the same room in two tabs as different people. The coffee scenario shows three earlier replies that need review and a fourth reply written after the edit. The mobile layout puts a single-tap action beside the timestamp. One action can reconfirm five replies together.

## Review the pilot

Use Node 24.18, npm, OpenSSL 3 and, for the disposable database tests, Docker. Run these commands in a clean checkout.

```sh
npm ci
npm run check
sh test/with-document-dbs.sh
```

The default check runs local package, SDK and SQLite tests. The [recovery example](docs/operations.md#check-the-host-signing-identity-offline) checks a synthetic host signing identity offline before opening a restored server. The Docker command exercises persistence, concurrent writes, sync and recovery on all three stores. The optional [three-host shutdown drill](docs/compatibility.md#prove-that-local-rooms-survive-another-host-shutting-down) installs one package in all three apps and stops Meteor while the other two keep working. The [archive checks](docs/hono.md#replay-the-five-ui-samples-across-installations), [Meteor smoke test](examples/meteor/README.md) and [two-browser demo](examples/superchat/README.md) have additional prerequisites.

For an installation in a separate app, run `npm pack` here and run `npm install /absolute/path/to/the-generated.tgz` in the host. Keep your existing web framework and database driver. The [compatibility table](docs/compatibility.md#tested-host-and-client-combinations) lists verified operations and limitations. Read the [backup, upgrade and rollback procedure](docs/operations.md) before switching a test installation to a new build.
