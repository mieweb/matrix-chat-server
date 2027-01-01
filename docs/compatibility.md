# Compatibility and baseline

The embedded `createMatrixServer` API targets the [Matrix v1.20 client API](https://spec.matrix.org/v1.20/client-server-api/) and uses [room version 12](https://spec.matrix.org/v1.20/rooms/v12/) fields for local tests. An empty version list deliberately claims no complete spec version. The table below covers that embedded API. The [federated lab](#federated-lab) uses the embedded API for shared rooms.

| Endpoint                                                       | Pilot status                                                                                | Test                                                  |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| GET /\_matrix/client/versions                                  | Partial discovery, empty versions                                                           | Packed Fastify fixture                                |
| GET /\_matrix/client/v3/account/whoami                         | Verified with a host-issued token, missing token and invalid token                          | Packed Fastify fixture                                |
| GET, POST login and POST logout                                | Optional one-use host ticket, one device per login                                          | Identity tests                                        |
| POST createRoom, invite, join, leave, kick                     | Local creation. Creator-managed membership on local and opt-in dynamic rooms                | Room tests                                            |
| PUT send, redact                                               | Text, optional local media, text edits and redactions with transaction deduplication        | Room and restart tests                                |
| GET joined_rooms, messages, members, event, state              | Current members, shared history, numeric pagination, no historical membership query         | Room tests                                            |
| GET /\_matrix/client/v1/media/preview_url                      | [Optional text or image previews](link-previews.md) for authorized users                    | Provider, policy and installed browser tests          |
| GET /\_matrix/client/v1/media/thumbnail/{server}/{id}          | Local cached preview JPEGs only                                                             | Fastify and installed browser tests                   |
| GET capabilities and pushrules/                                | Local room format, host-managed accounts, read-only empty global ruleset                    | SDK startup and sync tests                            |
| POST user/{userId}/filter, GET user/{userId}/filter/{filterId} | Account-scoped empty or timeline-limit filters, persisted across restart                    | SDK and three-store sync tests                        |
| GET sync                                                       | Initial and incremental timelines, 100-event cap, membership transitions, maximum 30 s poll | Sync tests                                            |
| Media upload, create, download and config                      | Optional [MX Vault integration](media.md) for local rooms                                   | Media and host tests                                  |
| Server-server API                                              | Pinned peers, signed v11 room events, profile queries and targeted device transactions      | [Native pair and Synapse tests](native-federation.md) |

Run `npm ci` and `npm run check`. The [package test](../test/pack.test.mjs) installs an npm tarball and Fastify in an isolated temporary directory. The application retains its original health route.

## Reference behavior

The [December 2026 UI reference](https://github.com/mieweb/ui/tree/20bf36ed22abf67d224ba0e071805d79fe25aa0e) passed the following Node 24 checks with database test URLs unset.

```sh
(cd packages/superchat-server && npm ci && npm test)
(cd examples/superchat-lab && npm ci && npm test)
```

The server passed 21 tests. The lab passed 23 and skipped nine database cases. In [Coffee after standup](https://superchat-lab.os.mieweb.org/), Sam answered the original invitation. Riley saw the new question first. Only Sam and the other earlier respondents need to review their answers.

The reference gateway orders writes, copies complete snapshots to its peers, keeps an archive in SQLite and wakes connected viewers. Each embedded installation owns its sessions, events, access decisions and reconnect positions. The optional lab bridge copies snapshots between application databases. It depends on the originating host for writes.

Room version 12 fields describe the local test format. IDs are opaque local identifiers. Shared version 11 rooms use [signed events](room-events.md). End-to-end encryption, federated media, public rooms, room upgrades and general event filtering remain unsupported. Use current room state rather than relying on historical membership queries.

Treat `next_batch` as an opaque value. When host permissions change the set of hidden rooms, the next sync includes `org.mieweb.superchat.reset: true` and a fresh authorized snapshot. Clear the prior projection, fill gaps using history and deduplicate by event ID. This reset is a pilot extension. A revoked device receives an authentication error instead.

## Tested host and client combinations

| Host                                         | Storage       | Demonstrated                                                                                                            |
| -------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| [Fastify 5](../examples/fastify/chimera.mjs) | MIE ChimeraDB | Host session, HTTP plugin, two-way text, persisted sync and export of all five samples                                  |
| [Hono 5](hono.md)                            | SQLite        | Authenticated request context, in-process Web Requests, restart, duplicate send and import with the source host stopped |
| [Meteor 3.6](../examples/meteor/README.md)   | MongoDB       | Packed installation, real Meteor Accounts login over DDP, HTTP history, logout and five round trips                     |

All use one server package. The optional Fastify peer is only needed by Fastify hosts. The packed-consumer test compiles a Hono app without Fastify installed and then a Fastify app under strict TypeScript settings. The same room and storage suites exercise all three databases. The [recovery drill](operations.md) restores an earlier local format including pending delivery state on each engine.

The [SuperChat example](../examples/superchat/README.md) uses two Chromium contexts and [Matrix JS SDK 45.4.0](client-interop.md). The SDK’s continuous sync loop exchanged text with the panel, resumed after a missed event and used the host’s HTTPS discovery document with an explicit origin check. Strict automatic discovery rejects the empty version list. Element remains unverified.

## Native Fastify federation

The [native pilot](native-federation.md) stores signing identity bindings, delivery queues and receipts in application storage. The packed Fastify pair uses real MIE ChimeraDB with separate collections. The optional Synapse comparison uses memory storage on the native side. Both tests cover signed requests and device delivery. Both also compare messages, edits, reconfirmations and redactions in fixed-membership shared rooms. The [dynamic membership test](dynamic-membership.md) exercises signed invites, joins and departures between pinned native hosts. [Partition tests](dynamic-membership.md#resolve-a-split) compare membership conflicts with Synapse and check stale confirmations after a removal. [The native roadmap](https://github.com/mieweb/matrix-chat-server/issues/17) tracks remaining federation work.

## Federated lab

The [public lab deployment](../examples/public-lab/README.md) runs three native TypeScript homeservers on one guest. Each uses a distinct server name and signing key. Hono, Fastify and Meteor store signed room events and retry queues in SQLite, MIE ChimeraDB and MongoDB respectively.

The [packed three-host exercise](../test/native-three.mjs) checks that a returning peer receives edits and reconfirmations with the same event IDs, timestamps and review status. It covers a fixed sample roster and [dynamic membership](dynamic-membership.md) in separate invite-only rooms on approved partners. The [separate reference test](../test/interop/fixture/README.md) runs Synapse only in Docker. Open internet federation and general client access to the public demo remain outside this test. SuperChat revision context and reconfirmation are application extensions. A standard client can send a reply without recording which revision it saw.

Matrix workspace links expire after 24 hours. Expiration does not delete stored data. The [optional bridge](../examples/public-lab/README.md#test-the-private-bridge) reopens legacy invitations until their slots are reused. Its comparison checks portable archive replay, while Matrix mode compares the same room's events across homeservers.

## Prove that local rooms survive another host shutting down

From the package root with Node 24, Docker and the Meteor CLI available, run

```sh
npm ci
sh test/with-document-dbs.sh --hosts
```

This opt-in check packs the server once and prints its SHA-256 digest. Each example installs that same tarball in a separate temporary directory. The Meteor test verifies an Accounts login, a room write and a MongoDB history read, then waits on a private pipe. With Meteor still running, Fastify with ChimeraDB and Hono with SQLite each create and read a room.

The test shuts down Meteor and requires its HTTP listener to refuse connections. Both remaining hosts must reread their original message by event ID, create and read a second room, and list exactly their own two rooms. Hono uses its in-process request API. All listeners bind to loopback and all databases are disposable. The first run may download npm, Docker and Meteor dependencies.

For a serverless host, use durable storage with atomic writes across instances. Keep the sync timeout below the function deadline and resume from the saved cursor. If review notifications are enabled, schedule the host’s `deliverPending()` worker independently of incoming requests and deduplicate deliveries by their stable IDs. See [Hono hosting](hono.md) and [operations](operations.md).

## Embedded server release limits

| Area             | Pilot behavior                                                                                                                                                                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Message security | Unencrypted text, synthetic data only. No end-to-end encryption, key exchange, device verification or key recovery. Terminate HTTPS at the host for any non-loopback use.                                                                            |
| Account recovery | The host owns sign-in and recovery. After losing a device, revoke the account's device sessions and exchange a new authenticated host session.                                                                                                       |
| Media            | Optional [local media](media.md) supports uploads, reservations and authenticated downloads. [Link previews](link-previews.md) have a separate thumbnail cache. Remote media and attachment thumbnails are unsupported.                              |
| Retention        | No automatic expiration, session cleanup or retention policy. The [event adapter](storage.md#per-event-storage) limits one journal to 12 MiB. Legacy documents remain limited to 8 MiB. Redaction does not erase snapshots or other clients’ copies. |
| Notifications    | Private sync notices and a host-driven outbox for reviews. Only a test delivery hook has been exercised. No APNs, FCM, Web Push, editable Matrix push rules or push gateway.                                                                         |
| Federation       | Off by default. [Explicit native peers](native-federation.md) support signed room and device messages, key verification and profile queries. Client-created rooms stay local.                                                                        |
| Distribution     | Unpublished, private npm package in a public source repository. Approval of source reuse, identity policy, release scope, security and rollback still belongs to the project owners.                                                                 |

Replaying a synthetic archive creates a new room and event history with new server timestamps. Room updates in the standalone embedded example require participants to use the same installation.
