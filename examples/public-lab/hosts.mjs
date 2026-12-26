import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { MongoClient } from 'mongodb'
import { Hono } from 'hono'
import Fastify from 'fastify'
import { createSQLiteStorage } from '@mieweb/matrix-chat-server'
import { createLab } from './lab.mjs'

// These IDs are always strings. ChimeraDB 0.1.0 also checks JSON arrays
// for scalar equality. A singleton $in avoids that work on every document
// in the preview collection. Keep the write and version filters unchanged.
export function labCollection(collection) {
  // ChimeraDB 0.1.0 updates one oplog clock even for unrelated workspaces.
  // Avoid competing with our own inserts and updates. Each caller still sees
  // its original result, including an unknown outcome. Never replay a write.
  let tail = Promise.resolve()
  function write(operation) {
    const result = tail.then(operation)
    tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
  return {
    collectionName: collection.collectionName,
    async findOne({ _id }) {
      const row = await collection.findOne({ _id: { $in: [_id] } })
      if (row && row._id !== _id) throw Error('Wrong workspace document')
      return row
    },
    insertOne: (row) => write(() => collection.insertOne(row)),
    updateOne: (filter, update) => write(() => collection.updateOne(filter, update)),
  }
}

export async function startHosts({
  sqlite,
  chimera,
  samples,
  honoPort = 4191,
  fastifyPort = 4192,
}) {
  const host = '127.0.0.1'
  const hono = new Hono()
  const serveHono = await createLab({
    engine: 'hono',
    storage: createSQLiteStorage(sqlite),
    samples,
  })
  hono.all('*', (c) => serveHono(c.req.raw))
  hono.onError(() => Response.json({ error: 'Unavailable' }, { status: 503 }))
  const server = createServer(async (req, res) => {
    const cancel = new AbortController()
    res.once('close', () => cancel.abort())
    try {
      const response = await hono.request('http://local' + req.url, {
        method: req.method,
        headers: req.headers,
        body: req.method === 'GET' ? undefined : req,
        duplex: 'half',
        signal: cancel.signal,
      })
      res.writeHead(response.status, Object.fromEntries(response.headers))
      res.end(Buffer.from(await response.arrayBuffer()))
    } catch {
      res.writeHead(503).end()
    }
  })
  const app = Fastify({ bodyLimit: 4 * 1024 * 1024 })
  const serveFastify = await createLab({
    engine: 'fastify',
    collection: labCollection(chimera),
    samples,
  })
  app.all('/*', async (req, reply) => {
    const cancel = new AbortController()
    reply.raw.once('close', () => cancel.abort())
    const response = await serveFastify(
      new Request('http://local' + req.url, {
        method: req.method,
        headers: req.headers,
        body: JSON.stringify(req.body),
        signal: cancel.signal,
      }),
    )
    reply.code(response.status).headers(Object.fromEntries(response.headers))
    return reply.send(await response.text())
  })
  app.setErrorHandler((err, _, reply) =>
    reply.code(err.statusCode ?? 503).send({ error: 'Unavailable' }),
  )
  await app.listen({ host, port: fastifyPort })
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(honoPort, host, resolve),
  )
  return { server, app }
}

if (import.meta.main) {
  const client = await MongoClient.connect(process.env.SC_LAB_CHIMERA_URI, {
    serverSelectionTimeoutMS: 5000,
    maxPoolSize: 6,
  })
  // Keep a full durability barrier per commit while avoiding a new rollback
  // journal for every small queue update on the guest's network-backed disk.
  const sqlite = new DatabaseSync(process.env.MATRIX_LAB_SQLITE)
  sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000')
  await startHosts({
    sqlite,
    honoPort: Number(process.env.MATRIX_HONO_PORT ?? 4191),
    fastifyPort: Number(process.env.MATRIX_FASTIFY_PORT ?? 4192),
    chimera: client.db().collection('matrix_preview'),
  })
}
