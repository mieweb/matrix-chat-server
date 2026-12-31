# Native Matrix federation with Fastify and ChimeraDB

Two Fastify applications can share a conversation, exchange edits and reconfirm replies using their own accounts, HTTP listeners and MIE ChimeraDB storage. Each application runs the TypeScript package without Synapse, Python, application-service credentials or a snapshot bridge.

**Shared rooms require explicit host approval.** The native test covers a fixed membership, signed Matrix room events and private review notices. The [lab deployment](../examples/public-lab/README.md) uses the same native exchange through three different applications and databases. [Issue #17](https://github.com/mieweb/matrix-chat-server/issues/17) tracks the remaining work.

## Run the native test first

Use Node 24.18 or later, npm, OpenSSL 3 and Docker. From the repository root run

```sh
npm ci
sh test/with-document-dbs.sh --native
```

The [test harness](../test/native-pair.sh) packs the server, installs it in a clean temporary project with Fastify and the MongoDB driver, and runs [two Fastify listeners](../test/native-pair.mjs) over loopback HTTPS. They use separate collections and driver connections in a disposable MIE ChimeraDB. The native entry point cannot import the application-service client or start a child process during this test.

The receiver commits a transaction, then the fixture substitutes an HTTP 503 for the response. Both apps and database clients restart. Sam's original device reads the message, a second device sees nothing, and a retry of the same transaction produces no second copy. The database stays up throughout this drill.

```mermaid
sequenceDiagram
    participant Alice as Alice's device
    participant First as First Fastify host
    participant Second as Second Fastify host
    participant Sam as Sam's phone
    Alice->>First: PUT sendToDevice
    First->>First: Commit the transaction to ChimeraDB
    First-->>Alice: Accepted
    First->>Second: Fetch and verify the pinned server key
    First->>Second: Signed PUT send with one device message
    Second->>Second: Commit receipt and message together
    Second-->>First: Simulated 503 after commit
    Note over First,Second: Restart both applications
    Sam->>Second: GET sync
    Second-->>Sam: Device event and next_batch
    First->>Second: Retry the same transaction ID
    Second-->>First: 200 with no duplicate delivery
    Sam->>Second: GET sync using next_batch
    Second-->>Sam: Previous batch acknowledged
```

## Configure a pair

Provision a persistent Ed25519 private key for each installation outside the database. Exchange the server name, key ID and public key through a trusted administrative channel. Use `federationPublicKey(signer)` to produce the unpadded base64 public value. A public key downloaded from a new peer without a trusted pin is insufficient.

The [Fastify mount](../examples/fastify/chimera.mjs) accepts an optional federation configuration. The example below assumes the host already has an authenticated account provider, a Fastify instance serving HTTPS and a dedicated database.

```ts
import { createPrivateKey } from 'node:crypto'
import { mountChat } from './examples/fastify/chimera.mjs'

const chat = await mountChat(app, {
  serverName: 'one.example.test',
  identity: accounts,
  database,
  federation: {
    signer: {
      keyId: 'ed25519:one',
      privateKey: createPrivateKey(await secrets.read('matrix-signing-key')),
    },
    peers: [
      {
        serverName: 'two.example.test',
        baseUrl: 'https://two.example.test:8448',
        address: '10.20.0.12',
        keyId: 'ed25519:two',
        publicKey: trustedPartnerKey,
      },
    ],
    profile: (id, origin) => directory.publicProfileFor(id, origin),
    deviceTypes: ['org.mieweb.test'],
  },
})
```

Reverse the names and keys on the other host. For a private endpoint, set `address` to the approved IP. The [network policy](network-policy.md) applies to both key lookups and signed requests. Use a PEM `ca` on the peer configuration for a private certificate authority. The HTTPS origin defaults to the explicit server name with the HTTPS scheme. No SRV or delegated discovery runs. Limit outbound access to the configured partners. Terminate TLS at the app or a trusted proxy preserving the exact path, encoded query and Matrix authorization header.

Fastify checks the host signing identity at startup. The first use binds the public key and ID under `<serverName>/federation/identity`. A different signing key with the same binding fails closed. Back up the database and private key separately. After initial enrollment, set `federation.requireExistingIdentity: true` to reject a missing binding. Follow the [offline restore procedure](federation-security.md#verify-a-restored-installation) before restarting. Standalone Fetch hosts should await `chat.federation.ready()` before serving traffic.

## Share a room between two applications

Configure the [two pinned peers](#configure-a-pair) with `rooms: true` inside each `federation` object. Device types are optional. Start the listeners and use a trusted host setup step to authorize the participants. In the example, `one` and `two` are the existing server instances. Each local role must be active, and the application must obtain its approval before calling `join`.

```ts
const a = one.federation!.rooms!
const b = two.federation!.rooms!
const alice = '@alice:one.example.test'
const sam = '@sam:two.example.test'
let state = await a.create(alice, [sam])
state = await b.join(state, sam)
const roomId = await a.install(state)
await b.install(state)
```

Each host signs only for its own users. The setup step passes an ordered list of [signed version 11 state events](room-events.md) between the host calls. Every participating host must verify and install the same final chain before chat starts. This step contains no messages, access tokens or private keys. Keep these privileged calls off public routes. Installing the same chain again preserves existing history. Changing its membership in place fails.

This pilot supports an invite-only room with shared history, fixed power levels and a maximum of 29 invitees. It accepts no further state changes. Ordinary client `createRoom` continues to create local rooms with `m.federate: false`. For changing membership, [create a separate room with dynamic membership](dynamic-membership.md).

### Try the coffee conversation

The [packed test](../test/native-pair.mjs) runs two separate Fastify listeners on HTTPS. Alice and Jordan use one installation. Sam and Riley use the other. Run the native command above to print the actual timestamps and review results. Each application has its own ChimeraDB collection.

```mermaid
sequenceDiagram
    participant Alice as Alice on host one
    participant A as Fastify one
    participant B as Fastify two
    participant Sam as Sam on host two
    Alice->>A: Send the coffee invitation
    A->>B: Signed room message
    Sam->>B: Reply with the original revision ID
    B->>A: Signed reply
    Alice->>A: Replace the question
    A->>B: Signed m.replace
    B-->>Sam: Sync the edit and a private review notice
    Note over A,B: Earlier replies need review. Riley answers the new wording.
    Sam->>B: Reconfirm one reply or a batch
    B->>A: Signed confirmation with exact revision IDs
    A-->>Alice: Sync the author's decision
```

1. Use normal client `PUT /_matrix/client/v3/rooms/{roomId}/send/{eventType}/{txnId}` requests. The local user comes from the host session. For each direction, have the sending host call `await chat.federation!.flush(otherServerName)`. The caller schedules further drains and retries.
2. On the receiving host, merge `/sync` and paginated history by event ID. Run `projectTimeline` on the authorized events. Preserve the snapshot used by the author at composition time. The [SuperChat event guide](superchat-events.md) shows the exact context, replacement and confirmation fields.
3. The test changes a coffee invitation into a request to fake an emergency. Sam's six replies and Jordan's one need review. Riley's reply to the new wording stays current. Only affected local accounts receive private review notices. The test push hook has one subscriber.
4. Sam reconfirms one reply, then five in one event. With both delivery workers paused, a second edit races a confirmation. On reconnect the old confirmation cannot endorse the new wording. A client repeating that outdated request gets HTTP 409. A new confirmation can cover all six replies.

A host can call `await chat.federation!.pending()` to sample the outstanding delivery count across destinations. Each room event counts once per destination, including during transfer into the transaction queue. The count includes queued device transactions and sends awaiting acknowledgement. A zero count alone cannot establish that remote histories agree. Compare the room events separately.

The sender durably saves a signed room event and its delivery destinations with the local timeline. The worker copies the event into the same ordered transaction queue used for device messages. A stable ID per destination and event allows a retry after a crash. A receipt must cover the specific event and contain no error. The receiving host verifies the request, event signature, content hash, room, sender, membership, predecessors, depth and authorization references before applying the transaction. It saves the receipt, projected client events, graph links, sync positions and private notices together.

The pilot accepts complete transactions of up to 50 room events from their originating server. Device messages use separate transactions. If an event arrives before its predecessors, the server retrieves the missing history from the authenticated sender. It commits the entire verified batch and receipt together. An unresolved gap, unsupported event, mixed transaction or missing receipt stops delivery. The [offline removal rule](dynamic-membership.md#when-the-removed-server-missed-an-event) lets the recipient revoke one exact join without admitting a disconnected event to the graph. The sender records [cancelled deliveries](dynamic-membership.md#operator-recovery) when a destination loses access. Investigate and retry the same transaction. A redaction scrubs its own target. A separately signed replacement can remain readable as an individual raw event even after SuperChat hides the original and all its revisions.

## Recover missing history

After reconnecting or restoring a snapshot, check each joined peer even when all delivery queues are empty. A lost final edit may never have a successor to trigger automatic recovery. Keep scheduling in the host so the same code works with a persistent worker or a serverless job.

```ts
const recovered = await chat.federation!.rooms!.repair(roomId, partnerServerName)
```

The result counts newly committed events. Retrying returns zero when the history is complete. Local writes and competing repair workers use the same compare-and-swap boundary. A recovered edit goes through the ordinary sync and private review notice path. Existing confirmation events retain the exact revision IDs their authors saw.

1. A signed [timestamp lookup](https://spec.matrix.org/v1.20/server-server-api/#get_matrixfederationv1timestamp_to_eventroomid) discovers the latest event. Native peers also return all current branch tips in the optional `org.mieweb.forward_extremities` field. With a peer that omits this field the lookup discovers one branch. A later transaction can still identify missing parents on another branch.
2. Signed [backfill requests](https://spec.matrix.org/v1.20/server-server-api/#get_matrixfederationv1backfillroomid) walk predecessors. The host must already trust the destination and have a joined member on that server. Local-only rooms stay inaccessible. The host can further restrict reads with `federation.allowHistory(roomId, origin)`.
3. The receiver verifies the original author of each event, including events relayed by another server. It applies only reachable events in parent-first order. Missing history, unauthorized events and invalid signatures fail the batch. No partially repaired timeline is published.

Each page contains up to 100 events and 1 MiB. One repair accepts up to 64 pages, 2,048 missing events and 8 MiB of response payloads. When using legacy storage the existing room document limit still applies. Only signed events retained since this upgrade are available for backfill. Earlier rows lack the original signatures and remain readable locally. An older gap without a signed copy requires a trusted backup. This is bounded recovery for the supported room version and event types.

Run `sh test/with-document-dbs.sh --native` to restore an old snapshot of a disposable ChimeraDB collection, restart both hosts and race two repair workers. The test checks the missing edit, review status, private notice and push, then repeats recovery with a redacted predecessor.

## Send to a specific device

1. Use `chat.federation.verifyPeer('two.example.test')` to check the peer over HTTPS. Use `chat.federation.queryProfile('@sam:two.example.test')` for a signed lookup. The receiving host must opt in through `profile`. It may return `null` to deny disclosure. Only active local users and the requested public fields qualify.
2. Obtain the specific target device ID through the test host. Send a bearer-authenticated [client request](https://spec.matrix.org/v1.20/client-server-api/#put_matrixclientv3sendtodeviceeventtypetxnid) to `PUT /_matrix/client/v3/sendToDevice/org.mieweb.test/txn1`. For example, use `{"messages":{"@sam:two.example.test":{"PHONE":{"body":"Coffee?"}}}}` with the actual device ID. The sender comes from the local session. An HTTP 200 here acknowledges durable enqueue.
3. Have a host worker call `await chat.federation.flush('two.example.test')`. The operation returns the number of accepted transactions. A worker draining more than one batch should call `await chat.federation.flushBatch(destination)` instead. It returns `{ sent, processed, full }`. Schedule another turn whenever `full` is true, even if `sent` is zero. Cancelled deliveries count toward the processing limit without counting as accepted transactions. Keep a periodic recovery pass for leases held by a stopped worker. On failure schedule a bounded retry with backoff. The library starts no timer or background listener. A stopped worker leaves pending items in storage.
4. Read `to_device.events` from the target's [sync response](https://spec.matrix.org/v1.20/client-server-api/#get_matrixclientv3sync). Save the opaque `next_batch` only after processing the response. Reuse it on the same device to acknowledge that batch. Never share cursors between devices.

The server signs [Matrix requests](https://spec.matrix.org/v1.20/server-server-api/#request-authentication) and sends [transactions](https://spec.matrix.org/v1.20/server-server-api/#put_matrixfederationv1sendtxnid) containing one `m.direct_to_device` event and an empty `pdus` array. This pilot accepts one explicitly allowed application event type per message and one concrete device. There is no wildcard fan-out, encrypted messaging or arbitrary server discovery.

## Bounds and failure handling

- Shared rooms support [event records](storage.md#per-event-storage) and legacy 8 MiB documents. Each host still accepts up to 1,024 inbound room transaction receipts per storage namespace. Each room permits 20 simultaneous graph tips. Persist the entire database and the corresponding signing key separately. Keep pending sends and backups as private as the messages.

- The sender retains up to 100 pending transactions and 1,024 transaction IDs per originating server. Each wire body is limited to 64 KiB. Each flush handles up to 50 items for one destination. An abandoned lease can be retried after 30 seconds. Network retries preserve the transaction, message ID and timestamp.
- The receiver records up to 1,024 transactions in an 8 MiB inbox shared by approved peers. Acknowledgement removes pending content and retains deduplication records. Unknown, expired and retired targets consume a receipt without disclosing account status. Each sync returns up to 100 messages for its device.
- When full, the pilot refuses new writes. A rejected send blocks later transactions for the same destination. Inspect the peer, network and policy before retrying. A withdrawn type remains blocked. Never delete receipts or silently advance a failed transaction. Use disposable synthetic stores until operators have reviewed [request budgets, retention and recovery](federation-security.md) for the deployment.
- Omitting `federation` or setting it to `false` leaves keys and federation routes unmounted. No existing room changes its `m.federate: false` policy. Device delivery requires a fresh session indexed with device messaging enabled.

## Optional Synapse interoperability test

After building the package, run `bash test/interop/synapse.sh` separately. The [fixture](../test/interop/synapse.mjs) runs one reference Synapse in an isolated Docker container with application services disabled. The native Fastify instance uses memory storage for this comparison. Each side verifies signed profile requests and receives a targeted message through sync. This test exercises a different implementation of the protocol. The native two-host test above establishes ChimeraDB persistence independently.

The [room fixture](../test/interop/room.mjs) also has Synapse create a private version 11 room. The fixture handles a signed invitation and calls `make_join` and `send_join` in isolation. The package verifies the resulting state. The two peers then send messages, replies, edits, confirmations and redactions in both directions. Tests read the events through both client APIs, compare IDs, senders, timestamps and content, and apply the same SuperChat projection to each authorized history. The SDK test shows that a standard reply without revision metadata retains unknown context after an edit.

## Three application hosts

The [native lab](../examples/public-lab/native/README.md) runs this package inside Hono, Fastify and Meteor. Each application talks directly to both peers and retains its own database. Run `sh test/with-document-dbs.sh --native-three` with the sample library and Meteor available to verify convergence with an offline peer.
