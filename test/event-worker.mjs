// Test-only process boundary. Database and session credentials travel over IPC,
// never through argv, logs or the command's inherited environment.
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import {
  createDocumentStorage,
  createEventStorage,
  createMatrixServer,
  createSQLiteStorage,
} from '../dist/index.js'

const serverName = 'recovery.test'
const head = serverName + '/rooms'

export async function openDatabase({ path, uri, collection }) {
  if (path) {
    const db = new DatabaseSync(path)
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
    return {
      storage: createSQLiteStorage(db),
      rows: () => db.prepare('SELECT id AS _id, data FROM matrix_state').all(),
      close: () => db.close(),
    }
  }
  const { MongoClient } = await import('mongodb')
  const client = await MongoClient.connect(uri, { serverSelectionTimeoutMS: 5000 })
  const rows = client.db().collection(collection)
  return {
    storage: createDocumentStorage(rows),
    rows: () => rows.find({}).toArray(),
    close: () => client.close(),
    drop: () => rows.drop(),
  }
}

export function host(base, deliveries = []) {
  const chat = createMatrixServer({
    serverName,
    storage: createEventStorage(base, serverName),
    identity: { authenticate: (id) => ({ id }), isActive: () => true },
    push: { subscribed: () => true, deliver: (notice) => deliveries.push(notice) },
  })
  async function request(token, path, body) {
    const res = await chat.handle(
      new Request('https://' + serverName + '/_matrix/client/v3/' + path, {
        method: !body ? 'GET' : path.includes('/send/') ? 'PUT' : 'POST',
        headers: { authorization: 'Bearer ' + token },
        body: JSON.stringify(body),
      }),
    )
    if (res.status !== 200) throw Error('Matrix request failed: ' + res.status)
    return res.json()
  }
  return { chat, request }
}

async function barrier(phase) {
  const go = once(process, 'message')
  process.send({ phase })
  await go
}

async function run({ target, alex, sam, edit, send, cursor, writer }) {
  const db = await openDatabase(target)
  let recover = !!writer
  let contend = false
  const { request } = host({
    async read(key) {
      const row = await db.storage.read(key)
      if (recover && key === head) {
        recover = false
        await barrier('journal read')
      }
      return row
    },
    async compareAndSwap(key, version, data) {
      if (contend && key === head) {
        contend = false
        await barrier('before competing write')
      }
      const won = await db.storage.compareAndSwap(key, version, data)
      if (!writer && won && key.startsWith(serverName + '/event/')) await barrier('event persisted')
      return won
    },
  })
  try {
    // Recovery must show the original edit before any sender retries it.
    const recovered = writer && (await request(sam, 'sync?since=' + cursor))
    const retry = await request(alex, send + 'edit', edit)
    if (!writer) throw Error('Edit finished without an event row')
    contend = true
    const message = await request(sam, send + writer, { msgtype: 'm.text', body: writer })
    return { retry, recovered, message }
  } finally {
    await db.close()
  }
}

if (import.meta.main) {
  try {
    const [job] = await once(process, 'message')
    process.send({ phase: 'done', result: await run(job) })
  } catch {
    process.send({ phase: 'worker failed' })
    process.exitCode = 1
  } finally {
    process.disconnect()
  }
}
