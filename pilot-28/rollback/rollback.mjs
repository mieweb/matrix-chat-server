// Only run through rollback.sh in an isolated checkout and disposable databases.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { backup, DatabaseSync } from 'node:sqlite'
import { MongoClient } from 'mongodb'
import * as legacy from '../legacy/dist/index.js'
import * as current from './dist/index.js'
import {
  CONTEXT,
  RECONFIRM,
  contextFor,
  projectTimeline,
  reconfirmationFor,
} from './dist/revisions.js'
import { loadNativeConfig } from './examples/public-lab/native/config.mjs'
import { listen } from './examples/public-lab/native/https.mjs'

const engines = ['hono', 'fastify', 'meteor']
const actors = ['alice', 'sam', 'riley']
const urls = [process.env.MATRIX_CHIMERA_URI, process.env.MATRIX_MONGO_URI]
const digest = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const clients = []
const close = (server) => new Promise((resolve) => server.close(resolve))

async function provision() {
  // Keep independent copies of the approved pins and the TLS/signing directory.
  const port = randomInt(30000, 45000)
  for (let i = 0; i < 3; i++) {
    const probe = createServer()
    probe.listen(port + i, '127.0.0.1')
    await once(probe, 'listening')
    await close(probe)
  }
  execFileSync(process.execPath, ['examples/public-lab/native/config.mjs', 'keys', String(port)], {
    stdio: 'ignore',
  })
  const receipt = readFileSync('keys/peers.json')
  writeFileSync('enrollment.json', receipt, { flag: 'wx' })
  assert.equal(new Set(Object.values(JSON.parse(receipt).pins)).size, 3)
}

function stores(name, api) {
  const db = new DatabaseSync(name + '.sqlite')
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  const collections = clients.map((c) => c.db().collection(name))
  const adapters = [
    api.createSQLiteStorage(db),
    ...collections.map((c) => api.createDocumentStorage(c)),
  ]
  async function inventory() {
    const rows = [db.prepare('SELECT id AS _id,version,data FROM matrix_state').all()]
    for (const c of collections) rows.push(await c.find({}).toArray())
    return rows.map((list) =>
      list
        .map(({ _id, version, data }) => [_id, version, data])
        .sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
    )
  }
  return { db, collections, adapters, inventory }
}

async function snapshot(from, to, expected) {
  // There are no application writers, open listeners, or delivery tasks here.
  const src = stores(from, current)
  let dst
  try {
    const rows = await src.inventory()
    const record = rows.map((list) => ({ rows: list.length, sha256: digest(list) }))
    if (expected) assert.deepEqual(record, expected)
    await backup(src.db, to + '.sqlite')
    dst = stores(to, current)
    for (const [i, c] of dst.collections.entries()) {
      assert.equal(await c.findOne({}), null)
      for (const [_id, version, data] of rows[i + 1]) {
        assert.ok((await c.insertOne({ _id, version, data })).acknowledged)
      }
    }
    assert.ok(digest(await dst.inventory()) === digest(rows), 'all keys/versions/bytes must match')
    cpSync(from + '-keys', to + '-keys', { recursive: true, errorOnExist: true, force: false })
    console.log(
      from,
      '->',
      to,
      'verified rows SQLite/ChimeraDB/MongoDB',
      record.map((r) => r.rows).join('/'),
    )
    return record
  } finally {
    src.db.close()
    dst?.db.close()
  }
}

async function run(name, api, scope, saved, action, { first = false, migrate = false } = {}) {
  const { db, adapters } = stores(name, api)
  const directory = name + '-keys'
  const enrollment = readFileSync('enrollment.json')
  assert.ok(readFileSync(directory + '/peers.json').equals(enrollment), 'independent peer receipt')
  const pins = JSON.parse(enrollment).pins
  const configs = engines.map((engine) => loadNativeConfig(engine, directory))
  const hosts = []
  const listeners = []
  const prefix = 'native/' + digest(scope) + '/'
  try {
    for (const [i, c] of configs.entries()) {
      const { serverName, signer, peers } = c
      const base = adapters[i]
      const expected = { keyId: 'ed25519:lab', publicKey: pins[engines[i]] }
      const binding = serverName + '/federation/identity'
      const key = (k) => (k === binding ? k : prefix + k)
      const scoped = {
        read: (k) => base.read(key(k)),
        compareAndSwap: (k, v, data) => base.compareAndSwap(key(k), v, data),
      }
      if (!first) {
        const check = { serverName, storage: base, signer, expected }
        await assert.rejects(
          current.verifyFederationRestore({ ...check, signer: configs[(i + 1) % 3].signer }),
        )
        await current.verifyFederationRestore(check)
        assert.ok(c.requireExistingIdentity)
      }
      const storage = api === current ? api.createEventStorage(scoped, serverName) : scoped
      if (api === current) {
        const before = await storage.recover()
        if (saved) {
          assert.equal(before.format, scope === 'original' ? 'legacy' : 'events')
          assert.equal(before.rooms, 1)
          assert.equal(before.events, saved.ids.length)
          const room = await storage.readRoom(saved.room)
          assert.deepEqual(
            room.events.map((e) => e.event_id),
            saved.ids,
          )
        } else assert.equal(before.format, 'empty')
        if (migrate) {
          assert.equal(before.format, 'legacy')
          assert.equal(await storage.migrate(), true)
          assert.equal(await storage.migrate(), false)
          assert.deepEqual(await storage.recover(), { ...before, format: 'events' })
        }
      } else
        assert.equal(
          JSON.parse((await scoped.read(serverName + '/rooms'))?.data || '{}').format,
          undefined,
        )
      const chat = api.createMatrixServer({
        serverName,
        storage,
        identity: { authenticate: (id) => ({ id }), isActive: (id) => id === actors[i] },
        federation: {
          signer,
          peers: Object.values(peers).filter((p) => p.serverName !== serverName),
          rooms: true,
          requireExistingIdentity: !first,
        },
      })
      await chat.federation.ready()
      await current.verifyFederationRestore({ serverName, storage: base, signer, expected })
      hosts.push({ serverName, storage, chat })
    }
    if (first) writeFileSync(directory + '/identity-bound', '', { flag: 'wx' })
    for (const [i, h] of hosts.entries())
      listeners.push(await listen(configs[i], { matrix: (r) => h.chat.handle(r) }))
    for (const h of hosts) {
      for (const peer of hosts) if (peer !== h) await h.chat.federation.verifyPeer(peer.serverName)
    }
    const result = await exercise(hosts, saved, action)
    for (const h of hosts) {
      assert.equal(await h.chat.federation.pending(), 0)
      if (api === current) {
        const info = await h.storage.recover()
        assert.equal(info.format, scope === 'original' && !migrate ? 'legacy' : 'events')
        assert.equal(info.rooms, 1)
        assert.equal(info.events, result.ids.length)
      }
    }
    console.log(
      name,
      scope,
      migrate ? 'converted' : scope === 'original' ? 'legacy' : 'per-event',
      result.ids.length,
      'events',
      digest(result.ids).slice(0, 16),
      result.review,
      '6/6 partner checks',
    )
    return result
  } finally {
    await Promise.all(listeners.map(close))
    db.close()
  }
}

async function exercise(hosts, saved, action) {
  const devices = []
  for (const [i, h] of hosts.entries())
    devices.push(saved?.devices[i] ?? (await h.chat.exchange(actors[i])))
  let room = saved?.room
  if (!room) {
    const ids = devices.map((d) => d.user_id)
    let state = await hosts[0].chat.federation.rooms.create(ids[0], ids.slice(1))
    for (const i of [1, 2]) state = await hosts[i].chat.federation.rooms.join(state, ids[i])
    room = state[0].room_id
    for (const h of hosts) assert.equal(await h.chat.federation.rooms.install(state), room)
  }
  async function call(i, path, body) {
    const res = await hosts[i].chat.handle(
      new Request(
        'https://local/_matrix/client/v3/rooms/' + encodeURIComponent(room) + '/' + path,
        {
          method: body ? 'PUT' : 'GET',
          headers: {
            authorization: 'Bearer ' + devices[i].access_token,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        },
      ),
    )
    assert.equal(res.status, 200)
    return res.json()
  }
  async function send(i, content, type = 'm.room.message') {
    const { event_id } = await call(i, 'send/' + type + '/' + randomUUID(), content)
    for (const h of hosts)
      if (h !== hosts[i]) assert.equal(await hosts[i].chat.federation.flush(h.serverName), 1)
    return event_id
  }
  async function read() {
    const histories = []
    for (const i of [0, 1, 2]) histories.push((await call(i, 'messages?dir=f&limit=100')).chunk)
    const ids = histories[0].map((event) => event.event_id)
    assert.equal(new Set(ids).size, ids.length)
    const rows = projectTimeline(room, histories[0])
    for (const other of histories.slice(1)) {
      assert.deepEqual(
        other.map((event) => event.event_id),
        ids,
      )
      assert.deepEqual(projectTimeline(room, other), rows)
    }
    return { room, ids, devices, rows, review: rows[1]?.metadata.review }
  }
  const text = (body) => ({ body, msgtype: 'm.text' })
  if (!saved) {
    const root = await send(0, text('Coffee at ten?'))
    await send(1, {
      ...text('Yes'),
      [CONTEXT]: contextFor((await read()).rows, root),
      'm.relates_to': { rel_type: 'm.thread', event_id: root },
    })
    await send(0, {
      ...text('* Coffee at eleven?'),
      'm.new_content': text('Coffee at eleven?'),
      'm.relates_to': { rel_type: 'm.replace', event_id: root },
    })
    assert.equal((await read()).review, 'needs_review')
    await send(2, {
      ...text('I saw the new time.'),
      [CONTEXT]: contextFor((await read()).rows, root),
      'm.relates_to': { rel_type: 'm.thread', event_id: root },
    })
  }
  const before = await read()
  if (saved) {
    assert.equal(
      digest(before),
      digest(saved),
      'same sessions, event IDs, revisions and confirmation state',
    )
    console.log(
      '  verified prior history',
      before.ids.length,
      'events',
      digest(before.ids).slice(0, 16),
      before.review,
    )
  }
  assert.equal(before.rows[0].revisions[0].text, 'Coffee at ten?')
  assert.equal(before.rows[2].metadata.review, 'current')
  if (action === 'confirm') {
    assert.equal(before.review, 'needs_review')
    await send(1, reconfirmationFor(before.rows, [before.rows[1].id]), RECONFIRM)
    assert.equal((await read()).review, 'reconfirmed')
  }
  if (action === 'continue') await send(2, text('Rollback branch works.'))
  return read()
}

async function main() {
  assert.ok(
    urls.every((url) =>
      /^mongodb:\/\/root:[a-f0-9]{48}@127\.0\.0\.1:\d+\/matrix_tests\?authSource=admin&directConnection=true&retryWrites=false$/.test(
        url,
      ),
    ),
  )
  assert.notEqual(...urls)
  try {
    for (const url of urls) clients.push(await MongoClient.connect(url))
    await provision()
    cpSync('keys', 'seed-keys', { recursive: true })
    const original = await run('seed', legacy, 'original', null, 'confirm', { first: true })
    const pre = await snapshot('seed', 'before')
    await snapshot('before', 'upgrade', pre)
    await run('upgrade', current, 'original', original)
    const fresh = await run('upgrade', current, 'new')
    const post = await snapshot('upgrade', 'after')
    await snapshot('before', 'rollback', pre)
    const continued = await run('rollback', legacy, 'original', original, 'continue')
    assert.equal(continued.ids.length, original.ids.length + 1)
    await snapshot('after', 'restored', post)
    await run('restored', current, 'original', original)
    await run('restored', current, 'new', fresh, 'confirm')
    await snapshot('before', 'conversion', pre)
    await run('conversion', current, 'original', original, null, { migrate: true })
    writeFileSync('rollback-passed', '', { flag: 'wx' })
    console.log(
      'PASS all three adapters, old-binary rollback, mixed-format restore and isolated offline conversion',
    )
  } finally {
    for (const client of clients) await client.close()
  }
}
main().catch((error) => {
  // Show only a local source location. Assertions may include synthetic credentials.
  const where = error.stack?.match(/rollback\.mjs:\d+:\d+/)?.[0] ?? 'driver'
  console.error('Rehearsal failed', error.name, where)
  process.exitCode = 1
})
