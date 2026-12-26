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
