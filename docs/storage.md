# Matrix storage adapters

The host owns the database connection. Each key holds an opaque string and
an integer version. An absent key has version zero. A successful
`compareAndSwap(key, expectedVersion, data)` advances that version by one.
When it returns `false`, read the current value before applying the change again.
An exception can mean the write outcome is unknown. Check the stored state
before retrying.

## Per-event storage

Wrap the host's existing adapter once, using the same server name that you supply to the server. For a shared database, scope **all keys** by installation before applying the wrapper. The Fastify example and new workspaces in the native lab use this layout.

```ts
import { createEventStorage, createMatrixServer, createSQLiteStorage } from '@mieweb/matrix-chat-server'

const storage = createEventStorage(createSQLiteStorage(db), serverName)
const report = await storage.recover() // before accepting traffic on a restored installation
const chat = createMatrixServer({ serverName, identity, storage })
```

For MongoDB or MIE ChimeraDB pass `createDocumentStorage(collection)` as the first argument. Use acknowledged, durable writes and strongly consistent reads. Each conditional write must be atomic for its key, including first creation. Keep the same layout and namespace on every process.

| Key suffix | Durable contents |
| --- | --- |
| `/event/<digest>` | One event, sync position and client transaction keys. Shared rooms include the signed event, predecessor and authorization links. A rejected late ancestor can have a graph entry with no client event. |
| `/room-index/<digest>` | One room's ordered event references, selected state event IDs, creator, graph heads, destinations and staged deliveries. |
| `/rooms` | Server position, room index references, invitations, receipts and notices. During a commit it also holds the changed rows needed to finish that transaction. |

Each reference records the row version and SHA-256 of the expected bytes. Keys use a digest of the exact event or room ID. These checks detect incomplete or mixed backups. They do not authenticate a database under hostile control. Restrict database access to the application and secure backup operators.

### Concurrent writers and crashes

1. A writer checks the durable head version and conditionally replaces it with the new position, directory and a journal of changed records. Losing that comparison means no rows were changed. The server reloads membership and context before trying again.
2. Once the journal is durable, any process can finish the same commit. Each row write is conditional on its previous version. A delayed helper cannot replace a later redaction or rewind an index. An already written row must match the recorded version and contents.
3. A final conditional write removes the journal. Readers that encounter a pending journal finish it first. Readers that race a replaced row retry against the newer head. Missing or inconsistent data at a stable head fails closed.
4. Only the logical position affects sync. Physical row versions, helper attempts and migration do not advance a client cursor. A lost acknowledgement is an uncertain result. Reuse the original Matrix PUT transaction ID. Check the outcome of a non-idempotent POST before retrying. Push consumers must still deduplicate by delivery ID.

Client reads and message writes for a specific room load only that room. Sync, notification delivery and operations spanning rooms can still project all rooms in memory. Indexes grow with history. One writer at a time publishes a head per namespace. The 12 MiB journal ceiling applies to the encoded change set including its indexes. Existing request, queue, receipt and backfill limits still apply. This is a bounded pilot.

### Existing rooms and backups

An empty store starts in event mode. Existing legacy documents remain readable and writable under their 8 MiB limit. To convert one, stop all writers, take a [consistent backup](operations.md#capture-a-consistent-backup) and first rehearse on a separate restore. Run `await storage.migrate()` and then `await storage.recover()`. Migration returns true only when it converts a legacy document. A restart can finish an interrupted conversion. Check the room and event counts, position, identities and a known client's history before enabling traffic. If the conversion is too large, the old head remains intact. Keep previous binaries away from converted stores. Restore a complete, matching backup to roll back.

Use `storage.readRoom(roomId)` only from trusted host code. It returns private state without user authorization. Clients must go through the normal authenticated API. The logical `storage.read(serverName + '/rooms')` compatibility view assembles a JSON projection on request. Direct database inspection should find separate event rows. A redaction overwrites the application's stored event representation. Previously delivered copies, staged sends, caches, logs, database journals and backups require their own retention controls.

### Reproduce the recovery drill

Run `npm run build && node --test test/event-storage.test.mjs test/event-process.test.mjs` for local checks. The [database harness](#run-the-storage-tests) repeats the process drill on MongoDB and ChimeraDB. It kills a writer after an event write, starts two helpers on the same unfinished journal, checks sync before retrying and races two more sends. It verifies one edit, two independent replies, one review notice and one subscribed push. The [three-host exercise](../test/native-three.mjs) reads event rows independently of the application processes and compares histories after partitions and missing-history repair.

## SQLite

Use a local file for durable state. The adapter creates the `matrix_state` table.
Each insert or update checks the version in the same SQL statement.

```ts
import { DatabaseSync } from 'node:sqlite'
import { createSQLiteStorage } from '@mieweb/matrix-chat-server'

const db = new DatabaseSync('matrix.sqlite')
const storage = createSQLiteStorage(db)
// Close db when the host stops.
```

## MongoDB and MIE ChimeraDB

Both use the MongoDB wire protocol. Supply a dedicated collection with
acknowledged writes and only the default unique index on `_id`. Keep each
state value within the database's document size limit. The host supplies
the MongoDB driver and keeps its connection string private.

```ts
import { MongoClient } from 'mongodb'
import { createDocumentStorage, type StorageDocument } from '@mieweb/matrix-chat-server'

const client = await MongoClient.connect(process.env.MATRIX_DATABASE_URI!)
const rows = client.db().collection<StorageDocument>('matrix_state')
const storage = createDocumentStorage(rows)
// Close client when the host stops.
```

The document adapter returns `false` for a duplicate first insert or a
concurrent change to the same record. An explicit ChimeraDB rollback on
its internal `oplog_clock` table is retried up to eight times with staggered delays and the same
version check. Other database errors omit driver text, which can contain
credentials, SQL or room data.

## Run the storage tests

With Node 24, Docker Engine 28 or later and a local Docker daemon, run
these commands from the repository root.

```sh
npm ci
sh test/with-document-dbs.sh
```

The script starts MongoDB 8 and MIE ChimeraDB 0.1.0-11.8 with random
passwords and dynamic loopback ports, runs the tests and removes its
containers, anonymous data volumes and network on exit. It also works
on a Linux CI runner with a local Docker daemon.

To use existing test databases, set `MATRIX_MONGO_URI` and
`MATRIX_CHIMERA_URI` to authenticated URIs naming dedicated test databases
and run `npm test`. The storage tests remove their randomly named keys and the conversation, replay and recovery tests drop their own unique temporary collections. Use a database with test-only create and drop permissions. An unset URI skips that
engine. SQLite and the simulated error cases always run.
