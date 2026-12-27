import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { createMemoryStorage } from '../dist/index.js'
import { CONTEXT } from '../dist/revisions.js'
import { createLab } from '../examples/public-lab/lab.mjs'

const archive = {
  schema: 'superchat/v1',
  title: 'Lunch',
  participants: [
    { id: 'sam', name: 'Sam' },
    { id: 'Sam', name: 'Samantha' },
  ],
  actions: [{ actorId: 'sam', command: { type: 'send', text: 'Meet at the station?' } }],
}

async function cluster(t, capacity = 3) {
  const secret = randomUUID()
  const ports = {}
  const names = ['hono', 'fastify', 'meteor']
  for (const engine of names) {
    const handle = await createLab({
      transport: 'bridge',
      engine,
      ports,
      secret,
      storage: createMemoryStorage(),
      capacity,
      samples: [],
    })
    const server = createServer(async (req, res) => {
      try {
        const response = await handle(
          new Request('http://127.0.0.1' + req.url, {
            method: req.method,
            headers: req.headers,
            body: req.method === 'GET' ? undefined : req,
            duplex: 'half',
          }),
        )
        res.writeHead(response.status, Object.fromEntries(response.headers))
        res.end(Buffer.from(await response.arrayBuffer()))
      } catch {
        res.writeHead(500).end()
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(
      () =>
        new Promise((resolve) => {
          server.close(resolve)
          server.closeAllConnections()
        }),
    )
    ports[engine] = server.address().port
  }
  async function send(engine, method, path, body, status, headers = {}) {
    const res = await fetch('http://127.0.0.1:' + ports[engine] + path, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
    const text = await res.text()
    assert.equal(res.status, status, engine + ' ' + method + ' ' + path)
    return text ? JSON.parse(text) : null
  }
  const lab = (engine, action, body, status = 200, headers) =>
    send(engine, 'POST', '/matrix/api/' + action, body, status, headers)
  const login = async (engine, space, actor = 'Sam') => {
    const { access_token, user_id } = await lab(engine, 'session', { space, actor })
    const matrix = (path, body, status = 200, host = engine, workspace = space) =>
      send(host, body ? 'PUT' : 'GET', '/_matrix/client/v3/' + path, body, status, {
        'x-lab-id': workspace,
        authorization: 'Bearer ' + access_token,
      })
    return { user_id, matrix }
  }
  return { lab, login }
}

test('peer writes reach the original workspace and all three hosts compare the same archive', async (t) => {
  const { lab, login } = await cluster(t)
  const { space, rooms, serverName } = await lab('hono', 'import', { archive })
  const roomId = rooms[0].id
  const peer = await lab('meteor', 'open', { space })
  assert.equal(peer.serverName, serverName)
  assert.deepEqual(peer.rooms, rooms)
  const owner = await login('hono', space, 'sam')
  const writer = await login('fastify', space)
  const reader = await login('meteor', space)
  assert.notEqual(writer.user_id, owner.user_id)
  assert.equal(reader.user_id, writer.user_id)
  const room = 'rooms/' + encodeURIComponent(roomId) + '/'
  const history = async (client) => (await client.matrix(room + 'messages?dir=f&limit=100')).chunk
  const root = (await history(reader)).at(-1).event_id
  const body = 'Yes, at noon.'
  const { event_id } = await writer.matrix(room + 'send/m.room.message/answer', {
    msgtype: 'm.text',
    body,
    'm.relates_to': { 'm.in_reply_to': { event_id: root } },
    [CONTEXT]: [{ event_id: root, revision_id: root }],
  })
  for (const client of [owner, reader, writer]) {
    const event = (await history(client)).at(-1)
    assert.equal(event.event_id, event_id)
    assert.equal(event.sender, writer.user_id)
    assert.equal(event.content.body, body)
  }
  const selection = { space, roomId }
  const exported = await lab('meteor', 'export', selection)
  assert.deepEqual(exported, {
    ...archive,
    actions: [...archive.actions, { actorId: 'Sam', command: { type: 'send', text: body } }],
  })
  const { results } = await lab('fastify', 'compare', selection)
  assert.deepEqual(results, [
    { engine: 'hono', database: 'SQLite', match: true },
    { engine: 'fastify', database: 'ChimeraDB', match: true },
    { engine: 'meteor', database: 'MongoDB', match: true },
  ])
  await reader.matrix(room + 'redact/' + encodeURIComponent(event_id) + '/remove', {})
  for (const action of ['compare', 'export']) {
    const error = await lab('hono', action, selection, 422)
    assert.doesNotMatch(JSON.stringify(error), /Yes, at noon|access_token/)
  }
  assert.deepEqual((await history(owner)).find((event) => event.event_id === event_id).content, {})
})

test('sessions are scoped to one host and workspace, and public callers cannot read internal storage', async (t) => {
  const { lab, login } = await cluster(t)
  const a = await lab('fastify', 'import', { archive })
  const b = await lab('meteor', 'import', { archive })
  assert.notEqual(a.space, b.space)
  assert.notEqual(a.rooms[0].id, b.rooms[0].id)
  const { matrix } = await login('hono', a.space)
  await matrix('account/whoami', undefined, 401, 'meteor')
  await matrix('account/whoami', undefined, 401, 'hono', b.space)
  await matrix('rooms/' + encodeURIComponent(b.rooms[0].id) + '/messages?dir=f', undefined, 404)
  await lab('hono', 'export', { space: a.space, roomId: b.rooms[0].id }, 404)
  await lab('fastify', 'session', { space: a.space, actor: 'unknown' }, 403)
  for (const headers of [{}, { 'x-matrix-lab-secret': 'incorrect' }]) {
    assert.equal(
      await lab('fastify', 'internal', { op: 'read', key: 'workspace/00' }, 404, headers),
      null,
    )
  }
})

test('reusing a capacity slot expires the old capability, its peer copy and its device session', async (t) => {
  const { lab, login } = await cluster(t, 1)
  const { space } = await lab('hono', 'import', { archive })
  const { matrix } = await login('meteor', space)
  await matrix('account/whoami')
  await lab('hono', 'import', { archive: { ...archive, schema: 'unknown' } }, 400)
  await lab('fastify', 'open', { space })
  const replacement = await lab('hono', 'import', { archive })
  assert.notEqual(space, replacement.space)
  for (const host of ['hono', 'meteor', 'fastify']) await lab(host, 'open', { space }, 404)
  await matrix('account/whoami', undefined, 401)
  await matrix('account/whoami', undefined, 401, 'meteor', replacement.space)
  assert.deepEqual(
    (await lab('meteor', 'open', { space: replacement.space })).rooms,
    replacement.rooms,
  )
})

test('default Matrix mode never falls back to the private bridge on a homeserver outage', async () => {
  // The second legacy transport can serve an explicit import even when every
  // Matrix peer is offline. A default import must fail closed in that case.
  const config = Object.fromEntries(
    ['hono', 'fastify', 'meteor'].map((engine) => [
      engine,
      {
        serverName: engine + '.example.test',
        baseUrl: 'http://127.0.0.1:1',
        asToken: 'unused',
      },
    ]),
  )
  const handle = await createLab({
    engine: 'hono',
    samples: [],
    config,
    storage: createMemoryStorage(),
  })
  const send = (body) =>
    handle(
      new Request('http://local/matrix/api/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
  assert.equal((await send({ archive })).status, 503)
  assert.equal((await send({ archive, transport: 'other' })).status, 400)
  const legacy = await send({ archive, transport: 'bridge' })
  assert.equal(legacy.status, 200)
  const { transport, space } = await legacy.json()
  assert.equal(transport, 'bridge')
  const shared = await handle(
    new Request('http://local/matrix/api/open', {
      method: 'POST',
      body: JSON.stringify({ space }),
    }),
  )
  assert.equal((await shared.json()).transport, 'bridge')
})
