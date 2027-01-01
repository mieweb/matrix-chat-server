import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import test from 'node:test'
import Fastify from 'fastify'
import { Hono } from 'hono'
import { plugin } from '../dist/fastify.js'
import { createMatrixServer, createMemoryStorage } from '../dist/index.js'
import { mountMatrix as mountHono } from '../examples/hono/server.mjs'
import { mountMatrix as mountMeteor } from '../examples/meteor/server/mount.mjs'

const upload = '/_matrix/media/v3/upload'
const download = '/_matrix/client/v1/media/download/'

test('Fastify isolates raw media parsers and forwards binary ranges without host credentials', async (t) => {
  const app = Fastify()
  t.after(() => app.close())
  app.post('/host', (req) => req.body)
  const bytes = Buffer.from([0xff, 0x00, 0x81, 0x0a])
  await app.register(
    plugin(
      async (request) => {
        assert.equal(request.headers.get('cookie'), null)
        if (request.method === 'PUT') {
          assert.equal(request.headers.get('content-length'), String(bytes.length))
          assert.deepEqual(await buffer(request.body), bytes)
          return Response.json({})
        }
        assert.equal(request.headers.get('range'), 'bytes=0-3')
        return new Response(bytes, {
          status: 206,
          headers: { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-3/10' },
        })
      },
      undefined,
      true,
    ),
  )
  const response = await app.inject({
    method: 'PUT',
    url: upload + '/test.example/abc',
    headers: { 'content-type': 'application/json', cookie: 'host=private' },
    payload: bytes,
  })
  assert.equal(response.statusCode, 200)
  const part = await app.inject({
    url: download + 'test.example/abc/photo.png',
    headers: { range: 'bytes=0-3', cookie: 'host=private' },
  })
  assert.equal(part.statusCode, 206)
  assert.equal(part.headers['content-range'], 'bytes 0-3/10')
  assert.deepEqual(part.rawPayload, bytes)
  const payload = { text: 'a'.repeat(65536) }
  const post = (url) => app.inject({ method: 'POST', url, payload })
  assert.equal((await post('/_matrix/client/v3/createRoom')).statusCode, 413)
  assert.deepEqual((await post('/host')).json(), payload)
})

async function mount(t, host, options) {
  if (host === 'Hono') {
    const app = new Hono()
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const chat = mountHono(app, { ...options, db })
    return { chat, request: (path, init) => app.request(path, init) }
  }
  const config = { ...options, storage: createMemoryStorage() }
  const chat = createMatrixServer(config)
  if (host === 'Fastify') {
    const app = Fastify()
    t.after(() => {
      // The last request can have returned an error before its final chunk.
      app.server.closeAllConnections()
      return app.close()
    })
    await app.register(chat.fastify())
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    return { chat, request: (path, init) => fetch(origin + path, init) }
  }
  // Exercise the same prefix stripping and Node streams as Meteor WebApp.
  const routes = new Map()
  mountMeteor({ use: (path, handler) => routes.set(path, handler) }, chat.handle, config)
  const server = createServer((req, res) => {
    const prefix = req.url.split('/').slice(0, 3).join('/')
    if (!routes.has(prefix)) return res.writeHead(404).end()
    req.url = req.url.slice(prefix.length)
    routes
      .get(prefix)(req, res)
      .catch((error) => res.destroy(error))
  })
  t.after(() => {
    server.closeAllConnections()
    return server[Symbol.asyncDispose]()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    chat,
    request: (path, init) => fetch('http://127.0.0.1:' + server.address().port + path, init),
  }
}

for (const host of ['Fastify', 'Hono', 'Meteor bridge']) {
  test(host + ' streams authenticated media larger than a JSON message', async (t) => {
    const blobs = new Map()
    const { chat, request } = await mount(t, host, {
      serverName: 'test.example',
      identity: { authenticate: (id) => ({ id }), isActive: () => true },
      media: {
        maxUploadSize: 2 * 1024 * 1024,
        store: {
          async put(bytes) {
            const id = randomUUID()
            blobs.set(id, await buffer(bytes))
            return id
          },
          async get(id) {
            return blobs.has(id) ? Readable.from([blobs.get(id)]) : null
          },
          async remove(id) {
            blobs.delete(id)
          },
        },
      },
    })
    const { access_token } = await chat.exchange('alice')
    const authorization = 'Bearer ' + access_token
    const bytes = randomBytes(1024 * 1024 + 1)
    const response = await request(upload + '?filename=report.bin', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/octet-stream' },
      body: bytes,
    })
    assert.equal(response.status, 200)
    const { content_uri } = await response.json()
    const path = download + content_uri.slice('mxc://'.length)
    assert.equal((await request(path)).status, 401)
    const downloaded = await request(path, { headers: { authorization } })
    assert.equal(downloaded.status, 200)
    assert.deepEqual(await buffer(downloaded.body), bytes)
    const oversized = await request(upload, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/octet-stream' },
      body: Readable.from([bytes, bytes, bytes]),
      duplex: 'half',
    })
    assert.equal(oversized.status, 413)
    assert.equal((await oversized.json()).errcode, 'M_TOO_LARGE')
    assert.equal(blobs.size, 1)
  })
}
