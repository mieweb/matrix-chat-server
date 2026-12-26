# Direct federation in the SuperChat lab

Each application instantiates the same packed TypeScript homeserver. Hono owns SQLite, Fastify owns MIE ChimeraDB and Meteor owns MongoDB. The apps each have an independent Matrix name, signing identity, client sessions, persistent history and delivery queue. The web UI can open any of the three. Alex always writes through Fastify, Sam through Meteor and Jordan through Hono. All three can read the same conversation from their own database.

## What crosses the network

1. The host creates a random invitation and a corresponding private workspace on each server. A mutually authenticated HTTPS channel coordinates the synthetic roster and initial, signed room state. Each application signs its own members. The same channel lets an invited browser select a test role through its owning application. Application access tokens stay local.
2. The sender's homeserver validates a message, edit or reconfirmation, saves the signed room event and queues it for both peers. The two receivers independently authenticate Matrix transactions and verify events, predecessors and membership using the [package](../../../docs/native-federation.md). Sample conversations and imports use the same path. The setup endpoint cannot transfer a timeline.
3. Each app serves its own timeline and sync cursor. Compare reads each app's independently stored history. A disconnected destination retries separately, including after a sender restart. On a missing predecessor the receiving app requests signed history from the sending peer. It checks the author, room, links and authorization before accepting the transaction. A manual check can also discover a missing final event without a later transaction.
4. A reconfirmation references specific event IDs and revisions. A later edit invalidates that acknowledgement. A reply lacking context stays unknown. These [SuperChat extensions](../../../docs/superchat-events.md) travel inside Matrix events.

## Network simulation

The [reviewer walkthrough](../README.md#simulate-a-network-partition) uses a lab-only control endpoint. Send a JSON POST to `/matrix/api/network` with a valid `space` and `roomId`. Omit `mode` to inspect all three hosts. Supply `localOnly: true` for a lightweight read of the current app’s policy. A change accepts one of `hono`, `fastify`, `meteor`, `offline`, `slow`, `gap` or `connected`. The private bridge has no simulator.

Each host authenticates control calls with pinned client certificates. It applies the setting in memory to the invitation’s entire workspace for up to ten minutes. A restart clears that host’s simulation settings. The response includes the mode, expiry and each app’s outbound delivery count. An unavailable host has a null count. A partial update or concurrent changes can report `mixed`. Choose **Restore network** again when all three apps respond. Pending events remain in the normal durable Matrix queues.

A partition pauses signed room delivery and denies signed history reads across the selected links. Both ends also reject a cross-link write for a remote role with HTTP 409. Local reads, local writes, diagnostics and the control channel remain available. Latency adds three seconds before receiving each transaction. Restoring links releases the existing workers. No firewall changes, room copying or replacement events are involved.

### Missing history

Send `mode: "gap"` to arm a single lost delivery to Meteor for the selected room. The next incoming message, edit or reconfirmation is processed by a disposable copy of the scoped TypeScript server. It authenticates and validates the transaction normally. Its writes live in memory for that request only. The sender receives its acknowledgement, so retrying the delivery queue cannot fill the gap. No stored events or queues are deleted. Redactions, state changes and other rooms bypass the simulation. A subsequent event that depends on the missing one can trigger automatic recovery.

After restoring links with `mode: "connected"`, submit `repair: true` with the same `space` and `roomId`, omitting `mode`. Each server asks both configured peers for signed room history. The control channel carries only the room identifier and progress, while the package verifies signed Matrix events over the private federation endpoints. The response's `recovered` count adds up newly installed events across the three stores. A failed check yields `null`. Use **Compare all** to check the result. A repeated check should add zero events.

The [three-host test](../../../test/native-three.mjs) exercises a process outage, concurrent writes on both sides of a live partition, a separate unaffected workspace, three isolated writers, delayed delivery, recovery of a missing final edit with empty queues and durable history equality. The [browser test](../network-verify.mjs) checks the original revision references and a fresh bulk confirmation on a phone-sized viewport.

## Boundaries

This is a closed three-peer lab for invented conversations. All three TLS listeners bind to loopback on the same guest. Pinned peers and the host-approved roster replace discovery and dynamic membership. A late participant sends their first reply after the edit, with membership already installed. Anyone with a link can play any of its roles. A local synthetic session expires after one hour and a workspace link after 24 hours. Expiration stops access and retries. It does not erase the database rows. Keep real conversations and credentials out of the lab.

The lab admits 2,048 active workspaces. Each invitation digest scopes its own [per-event store](../../../docs/storage.md#per-event-storage). Existing document-format invitations retain their original layout. The lab divides a budget of 500 timeline events among a workspace's rooms to leave capacity for two delivery receipts per event. Journal and per-transaction size limits still apply. The private snapshot bridge is a separate, explicitly enabled experiment. Native delivery never falls back to it.

## Verify

Use Node 24 or newer, OpenSSL 3, Docker, Meteor and the sample checkout. The test creates disposable databases and test-only identities.

```sh
npm ci
npm run check
SUPERCHAT_SAMPLES=/path/to/ui/examples/superchat-lab/samples.mjs sh test/with-document-dbs.sh --native-three
```

The packed test opens shared invitations through all three frameworks, compares seven histories, tests live edits, reconfirmations and a portable archive, then stops Meteor. Fastify and Hono continue writing. The test checks MongoDB while Meteor is offline and verifies automatic convergence after restart. The separate Synapse exercise runs only when requested with `bash test/interop/synapse.sh`.
