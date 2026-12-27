# Native Matrix federation with Fastify and ChimeraDB

Two Fastify applications can verify each other's Matrix server keys, request a public profile and deliver one signed message to a named device. The TypeScript package runs on the application's existing listener and stores its state in ChimeraDB through the host's MongoDB driver. It needs no Python, Synapse, application-service registration or snapshot bridge.

**Rooms remain local.** A device message goes to one device's `/sync` inbox. It has no room ID, shared timeline or revision history. The native endpoint rejects persistent room events. [Issue #17](https://github.com/mieweb/matrix-chat-server/issues/17) tracks remote room membership, history, edits and reconfirmations. The [three-host comparison lab](../examples/public-lab/README.md) still uses Synapse for those features.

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
        keyId: 'ed25519:two',
        publicKey: trustedPartnerKey,
      },
    ],
    profile: (id, origin) => directory.publicProfileFor(id, origin),
    deviceTypes: ['org.mieweb.test'],
  },
})
```

Reverse the names and keys on the other host. Use a PEM `ca` on the peer configuration for a private certificate authority. The HTTPS origin defaults to the explicit server name with the HTTPS scheme. No SRV or delegated discovery runs. Limit outbound access to the configured partners. Terminate TLS at the app or a trusted proxy preserving the exact path, encoded query and Matrix authorization header.

Fastify checks the host signing identity at startup. The first use binds the public key and ID under `<serverName>/federation/identity`. A different signing key with the same binding fails closed. Back up the database and private key separately. A missing binding looks like a first installation, so check both backups before starting a restored server. Production rotation, recovery from a missing binding and historical key distribution still need review. Standalone Fetch hosts should await `chat.federation.ready()` before serving traffic.

## Send and receive

1. Use `chat.federation.verifyPeer('two.example.test')` to check the peer over HTTPS. Use `chat.federation.queryProfile('@sam:two.example.test')` for a signed lookup. The receiving host must opt in through `profile`. It may return `null` to deny disclosure. Only active local users and the requested public fields qualify.
2. Obtain the specific target device ID through the test host. Send a bearer-authenticated [client request](https://spec.matrix.org/v1.20/client-server-api/#put_matrixclientv3sendtodeviceeventtypetxnid) to `PUT /_matrix/client/v3/sendToDevice/org.mieweb.test/txn1`. For example, use `{"messages":{"@sam:two.example.test":{"PHONE":{"body":"Coffee?"}}}}` with the actual device ID. The sender comes from the local session. An HTTP 200 here acknowledges durable enqueue.
3. Have a host worker call `await chat.federation.flush('two.example.test')`. The operation returns the number of accepted transactions. On failure schedule a bounded retry with backoff. The library starts no timer or background listener. A stopped worker leaves pending items in storage.
4. Read `to_device.events` from the target's [sync response](https://spec.matrix.org/v1.20/client-server-api/#get_matrixclientv3sync). Save the opaque `next_batch` only after processing the response. Reuse it on the same device to acknowledge that batch. Never share cursors between devices.

The server signs [Matrix requests](https://spec.matrix.org/v1.20/server-server-api/#request-authentication) and sends [transactions](https://spec.matrix.org/v1.20/server-server-api/#put_matrixfederationv1sendtxnid) containing one `m.direct_to_device` event and an empty `pdus` array. This pilot accepts one explicitly allowed application event type per message and one concrete device. There is no wildcard fan-out, encrypted messaging, remote room state or arbitrary server discovery.

## Bounds and failure handling

- The sender retains up to 100 pending transactions and 1,024 transaction IDs per originating server. Each wire body is limited to 64 KiB. Each flush handles up to 50 items for one destination. An abandoned lease can be retried after 30 seconds. Network retries preserve the transaction, message ID and timestamp.
- The receiver records up to 1,024 transactions in an 8 MiB inbox shared by approved peers. Acknowledgement removes pending content and retains deduplication records. Unknown, expired and retired targets consume a receipt without disclosing account status. Each sync returns up to 100 messages for its device.
- When full, the pilot refuses new writes. A rejected send blocks later transactions for the same destination. Inspect the peer, network and policy before retrying. A withdrawn type remains blocked. Never delete receipts or silently advance a failed transaction. Use disposable synthetic stores until retention, transport quotas and operator recovery are implemented.
- Omitting `federation` or setting it to `false` leaves keys and federation routes unmounted. No existing room changes its `m.federate: false` policy. Device delivery requires a fresh session indexed with device messaging enabled.

## Optional Synapse interoperability test

After building the package, run `bash test/interop/synapse.sh` separately. The [fixture](../test/interop/synapse.mjs) runs one reference Synapse in an isolated Docker container with application services disabled. The native Fastify instance uses memory storage for this comparison. Each side verifies signed profile requests and receives a targeted message through sync. This test exercises a different implementation of the protocol. The native two-host test above establishes ChimeraDB persistence independently.
