import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempDisposableSync, copyFileSync } from 'node:fs'
import { generateKeyPairSync, randomInt } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createDocumentStorage,
  createEventStorage,
  createMatrixServer,
  createMemoryStorage,
  federationPublicKey,
} from '../dist/index.js'
import { exerciseRoom } from '../examples/public-lab/native/membership.mjs'
import { labCollection } from '../examples/public-lab/hosts.mjs'
import { createLab } from '../examples/public-lab/lab.mjs'
import { loadNativeConfig } from '../examples/public-lab/native/config.mjs'
import {
  call,
  setupPath,
  networkPath,
  membershipPath,
  clientPath,
  listen,
} from '../examples/public-lab/native/https.mjs'
import { simulation } from '../examples/public-lab/native/network.mjs'
import { delivery } from '../examples/public-lab/native/delivery.mjs'

test('a lab peer needs the approved certificate to bootstrap or select a role', async (t) => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'lab-native-'))
  t.after(() => dir.remove())
  const root = join(dir.path, 'config')
  const script = 'examples/public-lab/native/config.mjs'
  const port = String(randomInt(22000, 41000))
  execFileSync(process.execPath, [script, root, port])
  const config = loadNativeConfig('hono', root)
  // Ask the OS for an ephemeral test listener. No fixed port is required.
  config.port = 0
  const server = await listen(config, {
    setup: () => ({ ok: true }),
    network: () => ({ ok: true }),
    membership: (_, source) => ({ ok: source === 'meteor' }),
    client: (_, source) => Response.json({ ok: source === 'meteor' }),
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const caller = loadNativeConfig('meteor', root)
  caller.peers.hono.baseUrl = 'https://127.0.0.1:' + server.address().port
  for (const [path, options] of [
    [setupPath, { method: 'PUT', body: {} }],
    [networkPath, { method: 'PUT', body: {} }],
    [membershipPath, { method: 'PUT', body: {} }],
    [clientPath + 'sync', { method: 'GET' }],
  ]) {
    assert.deepEqual(await call(caller, 'hono', path, options), { ok: true })
    await assert.rejects(call({ ...caller, https: {} }, 'hono', path, options), { status: 403 })
    await assert.rejects(call({ ...caller, https: config.https }, 'hono', path, options), {
      status: 403,
    })
  }
  const handle = await createLab({
    engine: 'hono',
    storage: createMemoryStorage(),
    config,
    enableBridge: false,
    samples: [],
  })
  t.after(handle.close)
  async function post(action, body) {
    return handle(
      new Request('http://local/matrix/api/' + action, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    )
  }
  assert.equal((await post('open', { space: '12f' + '0'.repeat(29) })).status, 404)
  assert.equal((await post('open', { transport: 'bridge' })).status, 404)
  assert.equal((await post('internal', {})).status, 404)
  await t.test('a native outage never selects the private bridge', (t) => checkOutage(t, config))
  copyFileSync(join(root, 'meteor.signing.pem'), join(root, 'hono.signing.pem'))
  assert.throws(() => loadNativeConfig('hono', root), /identity mismatch/)
})

test('restart retries a still-leased send without a further client write', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
  const attempts = []
  const runtime = (scope) => ({
    federation: {
      pending: async () => 1,
      flushBatch: async (destination) => {
        attempts.push([scope, destination, Date.now()])
        return { full: false }
      },
    },
  })
  const worker = delivery(createMemoryStorage(), runtime, ['A', 'B'])
  await worker.register('active', Date.now() + 60000)
  await worker.register('stale', Date.now() + 100)
  t.mock.timers.tick(101)
  await worker.resume()
  t.mock.timers.tick(1)
  await Promise.resolve()
  assert.deepEqual(
    attempts.map((a) => a.slice(0, 2)),
    [
      ['active', 'A'],
      ['active', 'B'],
    ],
  )
  t.mock.timers.tick(31001)
  await Promise.resolve()
  assert.equal(attempts.length, 4)
  assert.ok(attempts[2][2] - attempts[0][2] >= 30000)
  worker.close()
})

// A default import must fail closed with unavailable native peers. The optional
// bridge can still import independently when explicitly selected.
async function checkOutage(t, config) {
  const archive = {
    schema: 'superchat/v1',
    title: 'Lunch',
    participants: [{ id: 'sam', name: 'Sam' }],
    actions: [{ actorId: 'sam', command: { type: 'send', text: 'Meet at the station?' } }],
  }
  for (const peer of Object.values(config.peers)) peer.baseUrl = 'https://127.0.0.1:1'
  const handle = await createLab({
    engine: 'hono',
    samples: [],
    config,
    enableBridge: true,
    storage: createMemoryStorage(),
  })
  t.after(handle.close)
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
  const simulation = await handle(
    new Request('http://local/matrix/api/network', {
      method: 'POST',
      body: JSON.stringify({ space, mode: 'offline' }),
    }),
  )
  assert.equal(simulation.status, 404)
}

test('restart bounds slow reads, skips idle workspaces and retries uncertain queues', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  const seen = []
  const flushed = []
  const slow = Promise.withResolvers()
  const turn = () => new Promise((resolve) => setImmediate(resolve))
  const worker = delivery(
    createMemoryStorage(),
    (scope) => ({
      federation: {
        async pending() {
          seen.push(scope)
          if (scope === 'one') return slow.promise
          if (scope === 'two') throw Error('Unavailable')
          return 0
        },
        async flushBatch() {
          flushed.push(scope)
          return { full: false }
        },
      },
    }),
    ['other'],
  )
  for (const scope of ['one', 'two', 'three', 'four', 'five'])
    await worker.register(scope, Date.now() + 60000)
  await worker.resume()
  t.mock.timers.tick(1000)
  assert.deepEqual(seen, ['one', 'two'])
  slow.resolve(1)
  await turn()
  t.mock.timers.tick(251)
  await turn()
  assert.deepEqual(seen, ['one', 'two', 'three', 'four'])
  assert.deepEqual(flushed.sort(), ['one', 'two'])
  worker.close()
  t.mock.timers.tick(32000)
  assert.equal(seen.length, 4)
  assert.equal(flushed.length, 2)
})

test('Fastify looks up one exact workspace ID and preserves versioned writes', async () => {
  const row = { _id: 'test/one', version: 1, data: 'one' }
  const collection = labCollection({
    collectionName: 'matrix_preview',
    async findOne(filter) {
      assert.deepEqual(filter, { _id: { $in: ['test/one'] } })
      return row
    },
    async insertOne() {},
    async updateOne(filter, update) {
      assert.equal(this.collectionName, 'matrix_preview')
      assert.deepEqual(filter, { _id: 'test/one', version: 1 })
      assert.equal(update.$set.version, 2)
      return { acknowledged: true, matchedCount: 1 }
    },
  })
  const storage = createDocumentStorage(collection)
  assert.deepEqual(await storage.read('test/one'), { version: 1, data: 'one' })
  assert.ok(await storage.compareAndSwap('test/one', 1, 'two'))
  row._id = 'TEST/ONE'
  await assert.rejects(storage.read('test/one'), /storage read failed/)
})

test('overlapping lab writes share one ChimeraDB clock and surface uncertain outcomes once', async () => {
  const calls = []
  const gate = Promise.withResolvers()
  const collection = labCollection({
    async insertOne(row) {
      calls.push(row._id)
      await gate.promise
      throw Error('lost acknowledgement')
    },
    async updateOne(filter) {
      calls.push(filter._id)
      return { acknowledged: true, matchedCount: 1 }
    },
    async findOne() {
      return null
    },
  })
  const first = collection.insertOne({ _id: 'one' })
  const second = collection.updateOne({ _id: 'two', version: 1 }, {})
  const third = collection.updateOne({ _id: 'three', version: 2 }, {})
  assert.equal(await collection.findOne({ _id: 'unrelated' }), null)
  assert.deepEqual(calls, ['one'])
  gate.resolve()
  await assert.rejects(first, /lost acknowledgement/)
  for (const result of await Promise.all([second, third])) assert.equal(result.matchedCount, 1)
  assert.deepEqual(calls, ['one', 'two', 'three'])
})

test('membership setup resumes a committed room when its first acknowledgement is lost', async () => {
  const serverName = 'fastify.test'
  const base = createMemoryStorage()
  const key = () => ({
    keyId: 'ed25519:test',
    privateKey: generateKeyPairSync('ed25519').privateKey,
  })
  const signer = key()
  const peer = {
    serverName: 'hono.test',
    keyId: signer.keyId,
    publicKey: federationPublicKey(key()),
  }
  const start = (storage) =>
    createMatrixServer({
      serverName,
      storage: createEventStorage(storage, serverName),
      identity: { authenticate: (id) => ({ id }), isActive: () => true },
      federation: { signer, peers: [peer], rooms: true, dynamicMembership: true },
    })
  const chat = start({
    read: base.read,
    async compareAndSwap(address, version, data) {
      const won = await base.compareAndSwap(address, version, data)
      if (won && address === serverName + '/rooms') throw Error('stopped after commit')
      return won
    },
  })
  const creator = '@alex:' + serverName
  const { access_token } = await chat.exchange('alex')
  await assert.rejects(exerciseRoom(chat, creator, access_token), /stopped after commit/)
  const head = await base.read(serverName + '/rooms')
  const committed = JSON.parse(head.data).rooms[0].id
  const recovered = start(base)
  await assert.rejects(exerciseRoom(recovered, creator, 'invalid'), /recovery unavailable/)
  assert.deepEqual(await base.read(serverName + '/rooms'), head)
  assert.equal(await exerciseRoom(recovered, creator, access_token), committed)
  const after = JSON.parse((await base.read(serverName + '/rooms')).data)
  assert.equal(after.pending, undefined)
  assert.deepEqual(
    after.rooms.map((r) => r.id),
    [committed],
  )
})

test('a simulation expires without a browser, restoring only the affected workspace', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const peers = {
    hono: { serverName: 'h' },
    fastify: { serverName: 'f' },
    meteor: { serverName: 'm' },
  }
  const links = simulation(
    { peers },
    'hono',
    async () => ({ expires: 999999 }),
    () => ({ federation: { pending: async () => 1 } }),
  )
  const scope = 'b'.repeat(64)
  await links.local({ scope, mode: 'meteor', expiresAt: 601000 })
  assert.equal(links.paused(scope, 'm'), true)
  assert.equal(links.paused(scope, 'f'), false)
  assert.equal(links.paused('c'.repeat(64), 'm'), false)
  await assert.rejects(links.receive(scope, 'm'), { status: 503 })
  const calls = []
  const worker = delivery(
    createMemoryStorage(),
    () => ({
      federation: {
        flushBatch: async (destination) => {
          calls.push(destination)
          return { full: false }
        },
      },
    }),
    ['m', 'f'],
    links.paused,
  )
  t.after(worker.close)
  t.mock.timers.tick(599100)
  worker.schedule(scope, 999999)
  t.mock.timers.tick(1)
  assert.deepEqual(calls, ['f'])
  t.mock.timers.tick(1000)
  assert.deepEqual(calls, ['f', 'm'])
  assert.equal(links.blocked(scope, 'meteor'), false)
  await assert.rejects(links.local({ scope, mode: 'offline', expiresAt: Date.now() + 600001 }), {
    status: 400,
  })
  await assert.rejects(links.network({ space: 'x', mode: 'offline', localOnly: true }), {
    status: 400,
  })
  await assert.rejects(links.network({ space: 'x', mode: 'connected', destination: 'arbitrary' }), {
    status: 400,
  })
})

test('one simulated loss is specific to a verified message, one room and one workspace', async () => {
  const scope = 'b'.repeat(64)
  const roomId = '!demo'
  const peers = {
    hono: { serverName: 'h' },
    fastify: { serverName: 'f' },
    meteor: { serverName: 'm' },
  }
  const pulls = []
  const links = simulation(
    { peers },
    'meteor',
    async () => ({ expires: Date.now() + 700000, rooms: [{ id: roomId }] }),
    () => ({
      federation: {
        pending: async () => 0,
        rooms: {
          repair: async (id, peer) => {
            pulls.push([id, peer])
            return peer === 'h' ? 1 : 0
          },
        },
      },
    }),
  )
  const expiresAt = Date.now() + 60000
  const control = (options) => links.local({ scope, roomId, ...options })
  const delivery = (id, type, verified, target = scope) =>
    links.deliver(target, { origin: 'h', pdus: [{ type, room_id: id }] }, async (sandbox) => ({
      ok: verified,
      sandbox,
    }))
  await assert.rejects(control({ mode: 'gap', roomId: '!other', expiresAt }), { status: 400 })
  await control({ mode: 'gap', expiresAt })
  assert.equal((await delivery(roomId, 'm.room.redaction', true)).sandbox, false)
  assert.equal((await delivery('!other', 'm.room.message', true)).sandbox, false)
  assert.equal((await delivery(roomId, 'm.room.message', true, 'c'.repeat(64))).sandbox, false)
  assert.equal((await delivery(roomId, 'm.room.message', false)).sandbox, true)
  assert.equal((await control()).missed, false)
  assert.equal((await delivery(roomId, 'm.room.message', true)).sandbox, true)
  assert.equal((await control()).missed, true)
  assert.equal((await delivery(roomId, 'm.room.message', true)).sandbox, false)
  await control({ mode: 'gap', expiresAt })
  await assert.rejects(
    links.deliver(
      scope,
      { origin: 'h', pdus: [{ type: 'm.room.message', room_id: roomId }] },
      async () => {
        await control({ mode: 'offline', expiresAt })
        return { ok: true }
      },
    ),
    { status: 503 },
  )
  await assert.rejects(control({ repair: true }), { status: 400 })
  assert.deepEqual(pulls, [])
  await control({ mode: 'connected' })
  assert.equal((await control({ repair: true })).recovered, 1)
  assert.deepEqual(pulls, [
    [roomId, 'h'],
    [roomId, 'f'],
  ])
  for (const extras of [
    { repair: false },
    { repair: true, localOnly: true },
    { repair: true, mode: 'connected' },
  ])
    await assert.rejects(links.network({ space: 'test', roomId, ...extras }), { status: 400 })
})
