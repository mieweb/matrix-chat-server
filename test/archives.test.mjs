import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import Fastify from 'fastify'
import { Hono } from 'hono'
import { MongoClient } from 'mongodb'
import { mountChat } from '../examples/fastify/chimera.mjs'
import { mountMatrix } from '../examples/hono/server.mjs'
import { replayArchive } from '../examples/replay/archive.mjs'

const { MATRIX_CHIMERA_URI, SUPERCHAT_SAMPLES } = process.env

test(
  'five archives round-trip through Fastify/ChimeraDB and Hono/SQLite independently',
  { skip: !MATRIX_CHIMERA_URI || !SUPERCHAT_SAMPLES },
  async (t) => {
    const { samples } = await import(pathToFileURL(SUPERCHAT_SAMPLES))
    assert.equal(samples.length, 5)
    const accounts = new Set(samples.flatMap((sample) => sample.participants.map((p) => p.id)))
    const identity = {
      authenticate: (id) => (accounts.has(id) ? { id } : null),
      isActive: (id) => accounts.has(id),
    }
    const client = await MongoClient.connect(MATRIX_CHIMERA_URI)
    const collection = client.db().collection('archive_' + randomUUID().replaceAll('-', ''))
    t.after(async () => {
      try {
        await collection.drop()
      } finally {
        await client.close()
      }
    })
    const app = Fastify()
    t.after(() => app.close())
    // Give the mount its own disposable collection, even in a shared test database.
    const source = await mountChat(app, {
      identity,
      serverName: 'fastify.test',
      database: { collection: () => collection },
    })
    const fastify = {
      exchange: source.exchange,
      async handle(request) {
        const response = await app.inject({
          method: request.method,
          url: request.url,
          headers: Object.fromEntries(request.headers),
          payload: request.body ? await request.text() : undefined,
        })
        return new Response(response.payload, { status: response.statusCode })
      },
    }
    const dir = mkdtempDisposableSync(join(tmpdir(), 'matrix-archives-'))
    const db = new DatabaseSync(join(dir.path, 'rooms.sqlite'))
    t.after(() => {
      db.close()
      dir.remove()
    })
    const hono = new Hono()
    const sessions = new Map()
    hono.use('/chat/session', async (c, next) => {
      c.set('session', sessions.get(c.req.header('authorization')))
      await next()
    })
    mountMatrix(hono, { db, serverName: 'hono.test', identity })
    const target = {
      async exchange(id) {
        const authorization = 'Bearer ' + randomUUID()
        sessions.set(authorization, id)
        const response = await hono.request('/chat/session', {
          method: 'POST',
          headers: { authorization },
        })
        sessions.delete(authorization)
        assert.equal(response.status, 200)
        return response.json()
      },
      handle: (request) => hono.request(request),
    }
    const originals = []
    for (const sample of samples) {
      const result = await replayArchive(fastify, sample)
      assert.deepEqual(result.archive, sample)
      originals.push(result)
    }
    // The new installation must work after the source listener is gone.
    await app.close()
    await delay(5)
    for (const original of originals) {
      const imported = await replayArchive(target, JSON.stringify(original.archive))
      assert.deepEqual(imported.archive, original.archive)
      assert.notEqual(imported.roomId, original.roomId)
      const ids = new Set(original.events.map((e) => e.event_id))
      assert.ok(imported.events.every((e) => !ids.has(e.event_id)))
      assert.notEqual(imported.messages[0].time, original.messages[0].time)
      const summary = (result) =>
        result.messages.map((m) => [
          m.participantId.split(':')[0],
          ...m.revisions.map((v) => v.text),
          m.text,
          m.metadata.review,
        ])
      assert.deepEqual(summary(imported), summary(original))
      assert.doesNotMatch(
        JSON.stringify(imported.archive),
        /access_token|device_id|revision_id|origin_server_ts/,
      )
    }
  },
)
