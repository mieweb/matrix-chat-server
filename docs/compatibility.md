# Compatibility and baseline

The design targets the [Matrix v1.20 client API](https://spec.matrix.org/v1.20/client-server-api/) and considers [room version 12](https://spec.matrix.org/v1.20/rooms/v12/) for future federation. These are targets only. An empty version list deliberately claims no complete spec version.

| Endpoint                                          | Pilot status                                                                                | Test                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| GET /\_matrix/client/versions                     | Partial discovery, empty versions                                                           | Packed Fastify fixture                                              |
| GET /\_matrix/client/v3/account/whoami            | Verified with a host-issued token, missing token and invalid token                          | Packed Fastify fixture                                              |
| GET, POST login and POST logout                   | Optional one-use host ticket, one device per login                                          | Identity tests                                                      |
| POST createRoom, invite, join, leave, kick        | Local invite-only, creator manages membership                                               | Room tests                                                          |
| PUT send, redact                                  | Text, replacements and redactions with transaction deduplication                            | Room and restart tests                                              |
| GET joined_rooms, messages, members, event, state | Current members, shared history, numeric pagination, no historical membership query         | Room tests                                                          |
| GET sync                                          | Initial and incremental timelines, 100-event cap, membership transitions, maximum 30 s poll | Sync tests                                                          |
| Server-server API                                 | Disabled                                                                                    | No listener, outbound connection or federation route in the fixture |

Run `npm ci` and `npm run check`. The [package test](../test/pack.test.mjs) installs an npm tarball and Fastify in an isolated temporary directory. The application retains its original health route.

## Reference behavior

The [December 2026 UI reference](https://github.com/mieweb/ui/tree/20bf36ed22abf67d224ba0e071805d79fe25aa0e) passed the following Node 24 checks with database test URLs unset.

```sh
(cd packages/superchat-server && npm ci && npm test)
(cd examples/superchat-lab && npm ci && npm test)
```

The server passed 21 tests. The lab passed 23 and skipped nine database cases. In [Coffee after standup](https://superchat-lab.os.mieweb.org/), Sam answered the original invitation. Riley saw the new question first. Only Sam and the other earlier respondents need to review their answers.

The reference gateway orders writes, copies complete snapshots to its peers, keeps an archive in SQLite and wakes connected viewers. Each embedded installation must own its sessions, events, access decisions and reconnect positions. Future federation will require authenticated event exchange and independent room state resolution. Copying snapshots between databases does not establish federation.

Room version 12 fields describe the local test format. IDs are opaque local identifiers. No signed federation PDUs, end-to-end encryption, media, public rooms, room upgrades, client filters or server-to-server delivery are implemented. Use current room state rather than relying on historical membership queries.

Treat `next_batch` as an opaque value. When host permissions change the set of hidden rooms, the next sync includes `org.mieweb.superchat.reset: true` and a fresh authorized snapshot. Clear the prior projection, fill gaps using history and deduplicate by event ID. This reset is a pilot extension. A revoked device receives an authentication error instead.
