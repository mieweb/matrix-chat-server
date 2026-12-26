# Security review for the private federation pilot

This review covers signed traffic between configured partners in the invite-only v11 pilot. The three public demos run on one guest with a shared service account. They exercise separate signing identities and stores within one administrative trust boundary. Anyone holding a workspace link can play any role. Use fictional conversations only. Keep the private federation listeners and setup routes unreachable through the public gateway.

The allowlist for this deployment is `hono.native.test:19441`, `fastify.native.test:19442` and `meteor.native.test:19443`. Each peer uses its own TLS certificate at the pinned loopback address `127.0.0.1`. The lab looks up a workspace to route an incoming transaction before the package authenticates it. Restrict that listener to the guest.

## What the library enforces

| Boundary                   | Decision and verification                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Partners and transport     | Federation is off by default. A host selects the server names, HTTPS endpoints and Ed25519 public pins. The [network policy](network-policy.md) restricts DNS results and requires an explicit socket address for private or loopback destinations. TLS still validates the endpoint identity. No automatic discovery, delegated lookup or redirects.                                        |
| Server identity            | Node's crypto library handles Ed25519. The package implements Matrix request canonicalization, signing and verification. The server key response must match the configured pin. A peer cannot replace its pin by publishing another self-signed document. See [signature tests](../test/federation-signing.test.mjs).                                                                        |
| Information sharing        | Local rooms stay local. A profile requires an active account and host approval. A room invitation grants no read access. The [membership checks](dynamic-membership.md) and signed history checks still apply after a quota admits a request. The optional `allowHistory(roomId, origin)` can further restrict history and join responses. A false result or policy exception denies access. |
| Abuse and storage pressure | [Request budgets](#request-budgets) limit work. The [delivery and history limits](native-federation.md) bound transactions, queues and backfill. Keep failed sends and original transaction IDs for retry. Monitor queue depth and rejected work. Never delete receipts to free space.                                                                                                       |

## Request budgets

Each `createMatrixServer` instance starts with **600 credits per minute per verified origin** and **16 concurrent requests per origin**. One separate bucket with the same settings covers both public key and version requests together. Each bucket starts full and replenishes continuously at the configured rate. Retries also cost a credit. An active slot stays occupied until the host check and request processing settle, even if the caller disconnects.

Set `federation.limits` to override these defaults. This example assumes an application-owned quota service with an atomic reservation and a short timeout.

```ts
import type { FederationOptions } from '@mieweb/matrix-chat-server'

const limits: FederationOptions['limits'] = {
  requestsPerMinute: 120,
  concurrency: 4,
  allow: (origin, operation) => quotas.tryReserve(serverName, origin, operation),
}
```

Signed operations are `profile`, `transaction`, `history` and `membership`. A join is a membership operation. The callback receives only the verified origin and operation. It runs after local admission and before federation database access. Only literal `true` admits work. Exhausted budgets and negative decisions return HTTP 429. A failed quota service returns a generic HTTP 503. Neither failure creates a receipt. Public key and version requests use only the public budget.

Budget state resets on restart. Separate workers, server instances and lab workspaces have separate budgets. Use the shared callback for a deployment-wide peer quota and apply aggregate limits at the gateway. Limit anonymous and invalid requests by source **before** signature verification, including TLS handshakes, open connections, request time, headers and slow bodies. Never trust an arbitrary forwarded IP. The library checks federation request targets up to 8 KiB, authorization headers up to 4 KiB and parsed request bodies up to 64 KiB. Apply matching byte limits before an upstream framework buffers data. Monitor 401, 403, 413, 429, 503 and storage capacity without logging credentials, query strings, invitations or message bodies.

## Signing keys, restore and retention

1. **Provision separately.** Keep each Ed25519 private key in the host secret store. Restrict access to its service identity. Keep TLS keys, peer pin records, application secrets and database credentials separate. Verify server name, key ID, public key and endpoint with the partner through an independent channel. A new installation binds its public identity on first use. Record the approved pin outside the database.
2. **Restore offline.** Follow the [backup checklist](operations.md). Stop all writers and delivery workers. Include the event records, commit metadata, sync cursors, room graph, outbox, receipts, sessions, revocations and host identity mappings in one consistent recovery point. Restore keys separately. Check the stored binding and signer against the independent pin with `verifyFederationRestore` before any first-use binding can be created. Run event storage recovery before allowing traffic. Reconcile later revocations, redactions, subscription changes and deliveries before reopening. If any prerequisite is missing, keep the installation offline.
3. **Renew or retire.** Renew the TLS certificate before expiry and retest the configured endpoints. Preserve the Matrix signing key during routine TLS renewal. In-place signing-key rotation with historical key lookup is unsupported. Do not overwrite a binding or accept a replacement pin from the network. For a planned signing identity change, stage a separate server identity, exchange fresh pins independently and test new rooms before cutting over. Preserve any required old verification records under the retention policy. On suspected compromise, isolate the affected identity, suspend partner traffic, revoke affected sessions and review queued transactions and backups with the partner before resuming.
4. **Account for every copy.** Room history can include original wording, membership, authors and timestamps. The host must establish retention and erasure procedures for event rows, recovery records, notices, logs, replicas, exports, backups and partner copies. A redaction changes what clients can read. It cannot recall delivered copies. The lab's 24-hour link expiry does not purge storage. Never remove individual rows from a live event graph or restore an erased event from a stale backup.

## Verify a restored installation

Use the original server name and an independent copy of its approved public key ID and value. At enrollment, record `{ keyId: signer.keyId, publicKey: federationPublicKey(signer) }` in a separate trusted location. Never derive the expected value from the restored key during the check.

```ts
import { createEventStorage, verifyFederationRestore } from '@mieweb/matrix-chat-server'

const storage = createEventStorage(restoredDatabase, serverName)
await verifyFederationRestore({ serverName, storage, signer, expected: approvedPin })
const inventory = await storage.recover()
```

The first call checks the stored public binding and signs a fresh local challenge. It neither creates a missing identity nor contacts another server. Recovery can finish a pending write. Compare the returned inventory and known transaction IDs with the backup manifest, including any expected rooms, before starting the service. A matching signing key alone cannot prove that a backup is complete or current. Set `federation.requireExistingIdentity: true` on subsequent starts and await `chat.federation.ready()` before opening a Fetch listener. The lab records successful enrollment outside its databases. On upgrades it checks the pin receipt and requires existing database bindings.

Run `npm run build && node --test test/federation-{restore,recovery}.test.mjs` in Bash for the negative cases and the isolated SQLite backup drill.

## Review before allowing real data

- [ ] The owner and each partner approve the exact domains, endpoints, data classes, history visibility, roles, retention period and incident contacts. Include push destinations and which fields may leave the host.
- [ ] A senior engineer reviews the runtime, Matrix signing implementation, native crypto dependency, process isolation, secret custody and recovery plan. Repeat the partner and TLS checks behind the actual firewall and proxy.
- [ ] Rehearse an isolated restore with independent pins, an interrupted writer, a revoked account, a redaction and a pending notification. Test key loss and refusal to resume with a missing or different identity.
- [ ] Verify gateway budgets and shared quotas across workers, backup expiration and the partner's retention procedure. Obtain independent reproduction and owner approval before production deployment.

To repeat the local admission checks, run `npm run build` and `node --test test/federation-limits.test.mjs test/federation.test.mjs test/federation-signing.test.mjs`. These tests cover authentication, quota isolation, refill, concurrency, denied or unavailable callbacks, public routes and metadata bounds. They cannot approve partner relationships, a production firewall or operational key custody.
