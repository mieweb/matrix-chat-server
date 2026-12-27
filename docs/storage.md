# Matrix storage adapters

The host owns the database connection. Each key holds an opaque string and
an integer version. An absent key has version zero. A successful
`compareAndSwap(key, expectedVersion, data)` advances that version by one.
When it returns `false`, read the current value before applying the change again.
An exception can mean the write outcome is unknown. Check the stored state
before retrying.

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
