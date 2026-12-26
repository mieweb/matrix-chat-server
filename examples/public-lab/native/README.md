# Direct federation in the SuperChat lab

Each application instantiates the same packed TypeScript homeserver. Hono owns SQLite, Fastify owns MIE ChimeraDB and Meteor owns MongoDB. The apps each have an independent Matrix name, signing identity, client sessions, persistent history and delivery queue. The web UI can open any of the three. Alex always writes through Fastify, Sam through Meteor and Jordan through Hono. All three can read the same conversation from their own database.

## What crosses the network

1. The host creates a random invitation and a corresponding private workspace on each server. A mutually authenticated HTTPS channel coordinates the synthetic roster and initial, signed room state. Each application signs its own members. The same channel lets an invited browser select a test role through its owning application. Application access tokens stay local.
2. The sender's homeserver validates a message, edit or reconfirmation, saves the signed room event and queues it for both peers. The two receivers independently authenticate Matrix transactions and verify events, predecessors and membership using the [package](../../../docs/native-federation.md). Sample conversations and imports use the same path. The setup endpoint cannot transfer a timeline.
3. Each app serves its own timeline and sync cursor. Compare reads each app's independently stored history. A disconnected destination retries separately, including after a sender restart. A transaction with a missing predecessor waits for the prerequisite and a retry. There is no general backfill.
4. A reconfirmation references specific event IDs and revisions. A later edit invalidates that acknowledgement. A reply lacking context stays unknown. These [SuperChat extensions](../../../docs/superchat-events.md) travel inside Matrix events.

## Boundaries

This is a closed three-peer lab for invented conversations. All three TLS listeners bind to loopback on the same guest. Pinned peers and the host-approved roster replace discovery and dynamic membership. A late participant sends their first reply after the edit, with membership already installed. Anyone with a link can play any of its roles. A local synthetic session expires after one hour and a workspace link after 24 hours. Expiration stops access and retries. It does not erase the database rows. Keep real conversations and credentials out of the lab.

The lab admits 2,048 active workspaces. The package's bounded room document is scoped by the invitation digest. The lab divides a budget of 500 timeline events among a workspace's rooms to leave capacity for two delivery receipts per event. The 8 MiB document and per-transaction size limits still apply. The private snapshot bridge is a separate, explicitly enabled experiment. Native delivery never falls back to it.

## Verify

Use Node 24 or newer, OpenSSL 3, Docker, Meteor and the sample checkout. The test creates disposable databases and test-only identities.

```sh
npm ci
npm run check
SUPERCHAT_SAMPLES=/path/to/ui/examples/superchat-lab/samples.mjs sh test/with-document-dbs.sh --native-three
```

The packed test opens shared invitations through all three frameworks, compares seven histories, tests live edits, reconfirmations and a portable archive, then stops Meteor. Fastify and Hono continue writing. The test checks MongoDB while Meteor is offline and verifies automatic convergence after restart. The separate Synapse exercise runs only when requested with `bash test/interop/synapse.sh`.
