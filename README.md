# Embedded Matrix chat server

Run a local Matrix client API on an application's existing HTTP listener. The host owns accounts and the call that exchanges an authenticated session for a device token. The package is an unpublished TypeScript pilot. Use synthetic accounts and conversations only.

**[Native TypeScript federation](docs/native-federation.md)** is available as an opt-in Fastify and ChimeraDB pilot. Two installations can exchange [room messages, edits and reconfirmations](docs/native-federation.md#share-a-room-between-two-applications), verify signed keys, query public profiles and deliver messages to individual devices. Run `sh test/with-document-dbs.sh --native` after `npm ci`. The native server uses Node built-ins and the application's existing storage, without a separate homeserver process.

Client-created rooms remain local. Host-approved shared rooms use signed Matrix version 11 events. Choose a fixed roster or [invite new members over federation](docs/dynamic-membership.md). The [lab deployment](examples/public-lab/README.md) embeds this package in three directly federating applications. Synapse runs only in [isolated interoperability tests](test/interop/fixture/README.md). [Issue #17](https://github.com/mieweb/matrix-chat-server/issues/17) tracks remaining federation work. [Recover missing history](docs/native-federation.md#recover-missing-history) even when the original delivery queue is empty. [Try a network partition](examples/public-lab/README.md#simulate-a-network-partition) to see how the three live hosts reconcile edits and replies.

Before upgrading, [pin the address of each private peer](docs/network-policy.md) and review [federation request limits, signing keys and offline restore](docs/federation-security.md).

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

## Public reviewer demo

[Open the Matrix lab](https://superchat-lab.os.mieweb.org/matrix/) without signing in. In **Chat tools**, invite a second browser to play a different role on Hono, Fastify or Meteor. Look for **Native Matrix · TypeScript** in Chat tools to identify this release. Each app owns its room history in Hono’s SQLite, Fastify’s MIE ChimeraDB or Meteor’s MongoDB. The previous preview displays **Matrix federation** and uses Synapse.

Anyone with a link can play any role in that workspace. Matrix links expire after 24 hours. Expiry does **not** purge the underlying data. For comparison, [try the private bridge](https://superchat-lab.os.mieweb.org/matrix/?transport=bridge) with fresh samples. Existing bridge links reopen in that mode while their slots remain available. See [how to compare the backends](examples/public-lab/README.md).
