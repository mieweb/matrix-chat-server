# Disposable Synapse reference servers

Each test role has its own [Synapse 1.167.1](https://pypi.org/project/matrix-synapse/1.167.1/) homeserver. Each Synapse process owns a SQLite room database and signing key. The application databases remain separate. A local Matrix application service can register and act as synthetic users in the `@sc_` namespace. It has no administrative role or callback URL. All application-service tokens stay in the test container.

| Application | Independent Matrix server name | Private client port |
| ----------- | ------------------------------ | ------------------- |
| Hono        | `hono.superchat.test:18441`    | 18101               |
| Fastify     | `fastify.superchat.test:18442` | 18102               |
| Meteor      | `meteor.superchat.test:18443`  | 18103               |

All names resolve to loopback. Explicit ports avoid external discovery. Each homeserver uses the other two as its only federation peers, verifies their TLS certificates against the lab CA and fetches their signing keys directly. Synapse handles signed requests, room authorization, state resolution, retry queues and event backfill. Only fictional data belongs in this environment. Keep federation, application-service and admin traffic off the public gateway.

## Reproduce the offline test

Run from the repository root with Node 24 and Docker. The first run downloads Debian, Python and Synapse dependencies. It uses dynamic client ports bound to host loopback and removes its container on exit.

```sh
npm ci
npm run build
bash test/interop/fixture/local.sh --verify
```

The [exercise](verify.mjs) creates accounts on three real homeservers. It checks a local-only room, unauthorized federation requests and application-service privileges. It then stops the Meteor peer while Hono edits a message and Fastify reconfirms a reply. On restart, it compares membership, event IDs, timestamps, contents and SuperChat review status across all peers. It retries the transaction and replays duplicate, reversed history through the projection. This tests out-of-order **client history**, without deliberately reordering signed federation transactions.

For the independent comparison with the TypeScript package run `bash test/interop/synapse.sh` from the repository root. It reuses these isolated fixtures with one reference server and application services disabled. The [native deployment](../../../examples/public-lab/deploy/README.md) excludes this directory.
