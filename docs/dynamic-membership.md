# Invite a new server to a running room

Use this option when the host application knows the partner servers but people may join and leave during a conversation. Each application keeps its own users, keys and storage. A partner can join a room without installing the initial room graph ahead of time. The host controls which servers can connect.

## Enable and try it

1. [Configure each peer](native-federation.md#configure-a-pair) with its own persistent key and the public keys and HTTPS addresses of all other participants. Everyone needs to verify the original author of each event, including relay traffic.
2. Set both `rooms: true` and `dynamicMembership: true` on each application's `federation` configuration. Continue running the host's delivery and [repair](native-federation.md#recover-missing-history) workers.
3. Create a new invite-only version 11 room in trusted host code on Alice's server. Ordinary client `createRoom` retains its local-only `m.federate: false` policy. Previously provisioned fixed rooms retain their original membership.

```ts
// On Alice's server, after checking her application session.
const a = one.federation!.rooms!.membership!
const alice = '@alice:one.example.test'
const sam = '@sam:two.example.test'
const roomId = await a.create(alice)
await a.invite(roomId, alice, sam)

// On Sam's server, after Sam accepts in the application.
const b = two.federation!.rooms!.membership!
const pending = await b.invites(sam)
await b.join(roomId, sam)
```

The host API accepts full Matrix IDs and checks for active local actors. The application must authenticate the person requesting each operation. Keep privileged host calls private. For clients, use authenticated `POST /_matrix/client/v3/rooms/{roomId}/invite` with `{"user_id":"@sam:two.example.test"}`. Sam sees the invitation in `/sync` and can use `POST /_matrix/client/v3/join/{roomId}` or `POST /_matrix/client/v3/rooms/{roomId}/leave` to accept or decline. These routes enforce the application's `identity.authorize` policy. Encode room IDs as path segments.

## What happens at each step

```mermaid
sequenceDiagram
    participant A as Alice's server
    participant S as Sam's new server
    participant J as Jordan's existing server
    A->>S: Signed v2/invite with room creation and invitation
    S-->>A: Countersigned invitation
    A->>J: Queue signed invitation
    Note over S: Sam can see the invitation only
    S->>A: v1/make_join for Sam, room version 11
    A-->>S: Membership template
    S->>A: v2/send_join signed by Sam's server
    A-->>S: Room state and authorization chain
    S->>A: Backfill the signed join and its predecessors
    Note over S: Validate history before exposing the room
    A->>J: Deliver the signed membership change
```

The [Matrix invitation](https://spec.matrix.org/v1.20/server-server-api/#put_matrixfederationv2inviteroomideventid) reveals the signed create event and the invitation. A pinned host with no joined account cannot read the history. On [join](https://spec.matrix.org/v1.20/server-server-api/#joining-rooms), Sam's host verifies each event reachable from his signed join. It reconstructs the room locally before publishing the membership and shared history together. If the response is lost after the resident commits, retry the same operation. The signed decision survives restart and the remote host recognizes the same event ID.

- `b.leave(roomId, sam)` while invited uses [make_leave and send_leave](https://spec.matrix.org/v1.20/server-server-api/#leaving-rooms-rejecting-invites) to decline without joining.
- Once joined, Sam can leave locally. Alice can call `a.kick(roomId, alice, sam)` or use the authenticated `kick` client endpoint with Sam's user ID. The change reaches existing members through the delivery queue. A disconnected server learns about a removal after communication resumes.
- An account loses client history access on removal. A server loses history access when its last joined account leaves. Previously delivered copies stay in its storage. Rejoining requires another invitation and grants shared history again.

## Verify and understand the limits

Run `npm run build && node --test test/federation-membership.test.mjs` with Node 24 and OpenSSL 3. The [HTTPS tests](../test/federation-membership.test.mjs) use three mutually pinned servers and a fourth unapproved one. They cover mid-thread joins, lost acknowledgements, decline, rejoining, kicks, two accounts on one host, and blocked history reads.

This pilot implements creator-managed membership for native peers using the same initial room policy, shared history, immutable power levels and bounded [history repair](native-federation.md#recover-missing-history). The resident for invitation handshakes is the creator's server. The host should keep the creator joined while inviting new users. Third-party invites, public joins, arbitrary discovery, changes to power levels and migration of existing fixed rooms are outside this mode. The [separate Synapse comparison](native-federation.md#optional-synapse-interoperability-test) exercises a different room fixture.

### When a join response is lost

Retry the same join. The joining server saved the signed reply before sending it. A delayed response cannot use an earlier invitation to authorize a new membership. If the creator removes the user before the joining server installs the room, the signed removal for that exact pending join cancels it without granting history. A new invitation is required.

The sender rechecks the destination’s membership before sending a queued room event. When its last account has left, the sender cancels undelivered content for that room and still sends the departure. A valid earlier transaction for another room must receive its acknowledgement before delivery advances. The [interrupted join tests](../test/membership-rejoin.test.mjs) and [queue tests](../test/removal-gap.test.mjs) cover lost responses, a blocked send and duplicate delivery after restart.

When several accounts share a server, each withdrawal applies to one account. The receiver first tries to recover the missing history if another local member still appears joined. If the creator denies backfill because both accounts have been removed, the receiver can still cancel the exact signed, unanswered join and its invitation. A timeout leaves the delivery queued for retry. The [shared-server tests](../test/mixed-membership.test.mjs) cover both removal orders and independent join retries.

### When the removed server missed an event

Alice hosts Design. Bob goes offline. Carol posts a message and Alice removes Bob before he receives it. Alice’s signed removal refers to Carol’s message. Bob’s server cannot fetch that message after losing access.

1. The receiver verifies a single signed removal sent directly by the room creator’s server. It checks the local target, creator, room, power policy, authorization references, known depths and the exact signed join being withdrawn.
2. The receiver stores the signed removal separately from the event graph, keyed by that join. It commits the receipt and sync position together. The evidence can only revoke access. It cannot supply a missing parent, establish a new graph head or authorize a later message.
3. Bob’s client receives a leave through incremental `/sync`. Design disappears from `/joined_rooms`. Reads, writes and pending review notifications for Bob stop. Previously delivered data can remain on disk. A [local leave or kick](../test/local-departure.test.mjs) also retires pending reviews immediately, even if Bob rejoins before the push worker runs. Other accounts keep their own grants. Another local member who is still joined can repair the history normally.
4. If Bob was the last local member, the host needs a fresh invitation and successful join before it can read shared history again. Normal backfill validates the signed graph, including the removal, before the new join takes effect. The new grant can include earlier messages under the shared-history policy. Replaying the old withdrawal cannot cancel it.

### Operator recovery

- Check the destination, peer pins and remaining members. Retry the same transaction after reconnecting. A failed request, unavailable store or invalid receipt leaves authorized work queued. Keep the signing identity, room store and outbox together across restarts.
- Each cancellation in the native sender’s `<server>/federation/outbox` record maps a transaction ID to its signed departure event ID in `cancelledBy`. The sender keeps the deduplication ID. The return value from `flush` counts acknowledged sends only. A request already in flight at removal may have arrived.
- For missing evidence, an unexpected signer, a mixed batch or an unresolved predecessor outside this case, preserve both stores, isolate the affected route and verify the [recovery checklist](operations.md) before resuming. Do not clear the queue, widen history access or manufacture a receipt. Keep dynamic membership enabled on the recovery worker.
- Upgrade both peers. Older versions do not understand pending withdrawals. Never open an affected store with an older writer. Use a compatible [offline restore](federation-security.md) and reconcile later membership changes before serving clients again.

## Resolve a split

Suppose Alice removes Sam on one server while Sam, still isolated, confirms a reply on another. When a server learns of the removal first, it keeps the later confirmation out of client history. Sam's confirmation cannot establish agreement on that server. A server that already accepted a message before learning of the removal keeps that earlier history. The resolved membership controls further access on every server. After a rejoin, an old queued confirmation, message or redaction cannot use the new membership to pass authorization. The event must reference the membership in effect when the receiver admits it.

For these invite-only rooms, every new event names its predecessors and the state that authorized it. The server checks that state and the current state separately. Accepting or declining an invitation requires the exact invitation the user received. A delayed answer cannot decide a newer invitation, and a delayed departure cannot undo a later rejoin.

- A signature, room policy, authorization or predecessor failure prevents the transaction from committing. This pilot rejects that batch as a unit. A sender must resolve the error before that queue can advance.
- An otherwise valid event can no longer be authorized by current membership. The server records this [soft failure](https://spec.matrix.org/v1.20/server-server-api/#soft-failure) as a signed graph entry. It cannot trigger a notification, redact a message, change a review, become a parent for a new local message or start a history read. An accepted descendant can still require the entry for verification.
- When branches meet, the server [resolves their state together](https://spec.matrix.org/v1.20/rooms/v11/#state-resolution). It considers the authorization history of all competing memberships, processes moderator removals with their prerequisites, then checks remaining events in timestamp and event ID order. This ordering assumes the one immutable power-level event in the supported room policy.
- Readers can request `/sync?use_state_after=true` and use `state_after.events` for the resolved membership. With the default sync format, a losing state update can produce a limited timeline and a fresh state checkpoint. Clients can page backward using `prev_batch`.
- Concurrent message edits use the [Matrix replacement rules](https://spec.matrix.org/v1.20/client-server-api/#applying-mroommessage-replacements). For equal timestamps the lexicographically larger event ID wins. A confirmation for the other edit remains stale until the author reviews the winning revision.

Run `npm run build && node --test test/state-resolution.test.mjs` to exercise opposite delivery orders, a removal during isolation, an equal-time edit, a reconnect and both sync formats. The [optional Docker test](../test/interop/synapse.sh) sends an unauthorized removal and a delayed message to a live Synapse server. It also compares the TypeScript result for [six signed forks](../test/interop/resolution.mjs) with Synapse's own version 11 resolver. Synapse and Python are confined to the isolated test. Arbitrary power changes, bans, restricted joins and other room versions require additional authorization and state-resolution work.
