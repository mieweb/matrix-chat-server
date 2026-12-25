# Independent native Matrix integration review

Reviewed the working tree above `8fe71f8` on December 25, 2026. This assessment concerns the synthetic pilot on a single trusted guest. It does not authorize a merge, production launch or npm publication.

## Evidence

- All three development homeservers returned their expected application-service identity. Anonymous identity reads returned 401 and application-service access to the administrator user list returned 403 on every peer. I did not stop or modify the shared development peers.
- All seven application-service tests passed under Node 24.18.0. They cover correct credential placement, identity binding, redirect refusal, invalid origins and paths, and sanitization of upstream errors.
- I ran `bash examples/public-lab/synapse/local.sh --verify` on an independent, disposable cluster of three Synapse 1.167.1 processes. The private peer allowlist and TLS checks passed. An unapproved signed origin and unsigned requests could neither join nor fetch a test event. An approved peer could neither join nor read a local-only room. The service could neither impersonate users outside its namespace nor administer the homeserver.
- With the Meteor peer stopped, Hono edited the question and Fastify reconfirmed the reply. After restart, Meteor retained its signing identity. All peers agreed on membership, event IDs, timestamps, content and SuperChat review state. Retrying the same transaction returned the same ID. Reversed and duplicated client history gave the same projection. The test did not force out-of-order signed federation transactions.

## Issue #1 section 8

| Item | Independent assessment |
| --- | --- |
| Partner and data boundary | Technical checks passed for three named private peers and fictional data. Record explicit agreement on that scope before marking the whole item done. |
| Senior review and key management | Synapse owns the signed protocol and each peer has a different persistent signing identity. Keep the senior review open for key custody, rotation, backup and recovery. |
| Discovery and authentication | Verified for fixed private names, explicit ports and a private CA, including refusal of unauthorized requests and Meteor key persistence across restart. This scope excludes public discovery and delegation. |
| Joins, PDU checks and state resolution | Basic remote joins passed using Synapse. Separate negative and conflict tests for incoming events and state resolution remain open. |
| Durable queue and competing workers | Recovery and transaction idempotency passed. No independent two-worker or sender-restart proof. |
| Offline and reordered delivery | Offline peer recovery passed. Duplicate transactions and shuffled client history passed. Keep the full item open for actual reordered and duplicate federation deliveries. |
| Independent reviewer exchange | Pass for the Synapse-backed pilot. Standard operations include private room creation, invites, joins, text, replies, replacements, sync and history. A compatible client is required to interpret SuperChat revision context and reconfirmation events. The embedded TypeScript homeserver still operates locally. |

## Boundaries and follow-up

- Lab sessions are server-generated, selected-room scoped and short-lived. The latest code checks actor membership on session creation and subsequent client requests. Reads use a local observer. An unlisted workspace link authorizes the entire synthetic workspace, including role selection and export. A live role must never stand in for real-user authorization. For production, recheck permissions on long-poll completion and enforce user-specific reads and revocation.
- Each Synapse uses its own SQLite database. The application databases cache the room directory. A match compares Matrix histories and does not establish that three application databases store interchangeable Matrix event logs.
- All three app processes can use the three scoped service tokens on one trusted guest. Production deployments require separate trust boundaries, least-privilege identity delegation and protected key backups. The documented 24-hour link expiry does not purge server records. Monitor disk usage and schedule retention and cleanup before sustained anonymous use.

## Finding to resolve before declaring the preview ready

The native gateway acceptance run with the bridge secret and peer ports absent failed intermittently during fresh workspace provisioning. In one disposable cluster, seven rooms were created and a Hono workspace opened on all three applications before creating a new Fastify workspace returned 503. On a separate instrumented run the initial Hono open returned 503 after 35.3 seconds. The stack pointed to the final observer's membership convergence check in `examples/public-lab/federated-rooms.mjs` (line 106 in the tested version). The machine was under exceptionally heavy load. The implementer independently reproduced the same issue and is sequencing observer joins before participant invites. Re-run the full native API acceptance check after that change. This finding concerns sample provisioning. It does not invalidate the independent Synapse exchange and offline proof described above.

The membership guard and installation instructions raised during review were updated in the working tree. The review did not involve deployment, a public GitHub action or any change to the shared development homeservers.

## Published follow-up, commit `6c33abb`

**Passed on the public guest at 2026-12-25 23:50 UTC.** I reviewed the join-order change. It now adds each remote observer in turn and waits for all connected observers to see each other before the originating homeserver invites participants. It waits for participant membership before seeding, checks the late participant at their actual join, and limits concurrent room provisioning to three. This addresses the membership ordering failure observed above.

I made one anonymous creation request with an empty JSON object on Fastify, followed by one reopen request each on Hono and Meteor for that same synthetic workspace. All three returned HTTP 200 with Matrix transport and three distinct homeserver identities. All seven unique room IDs matched in the same order, and the full room metadata matched across all three views. Fastify creation took 21.713 seconds. Hono and Meteor reopen took 0.264 and 0.258 seconds respectively.

The reported provisioning issue did not recur in this run. Creation latency is still noticeable. This single-sample check verifies public creation and interoperability of the room directory. It does not measure sustained load or replace the separate live-event, offline and isolation checks. No further guest changes or messages were made.

## Final code addendum, commit `5f9cad4`

The invitation check now waits until all connected observers see each invite before the corresponding join, then confirms joined membership before seeding. This also covers the late participant. Concurrent room setup is bounded at four per batch. The per-application FIFO queue claims its one prepared workspace before waiting, keeps imports separate, discards a spare with less than 23 hours remaining, and permits later work after a failure. I found no blocking issue in this delta.

All five focused helper tests passed with `node --test test/workspaces.test.mjs`. This was a code review and local queue test only. The live results above apply to `6c33abb`. The new invitation checks and latency under concurrent demand still need runtime evidence for this revision.
