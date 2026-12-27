import assert from 'node:assert/strict'
import test from 'node:test'
import { createEventStorage, createMemoryStorage, createMatrixServer } from '../dist/index.js'

const serverName = 'events.test'
const root = serverName + '/rooms'
const eventPrefix = serverName + '/event/'
function tracking() {
  const base = createMemoryStorage()
  const writes = []
  const reads = []
  const storage = {
    async read(k) {
      reads.push(k)
      return base.read(k)
    },
    async compareAndSwap(k, v, data) {
      const won = await base.compareAndSwap(k, v, data)
      if (won) writes.push(k)
      return won
    },
  }
  return { storage, reads, writes, open: () => createEventStorage(storage, serverName) }
}
async function app(storage) {
  const chat = createMatrixServer({
    serverName,
    storage,
    identity: { authenticate: (id) => ({ id }), isActive: () => true },
  })
  const { access_token } = await chat.exchange('alex')
  return async (path, data) => {
    const res = await chat.handle(
      new Request('https://events.test/_matrix/client/v3/' + path, {
        headers: { authorization: 'Bearer ' + access_token },
        method: !data ? 'GET' : path === 'createRoom' ? 'POST' : 'PUT',
        body: JSON.stringify(data),
      }),
    )
    assert.equal(res.status, 200)
    return res.json()
  }
}
const message = (body) => ({ msgtype: 'm.text', body })

test('a room query skips other timelines, appends touch one event and redactions overwrite the stored body', async () => {
  const { storage, open, reads, writes } = tracking()
  const call = await app(open())
  const first = (await call('createRoom', {})).room_id
  await call('createRoom', {})
  const path = 'rooms/' + first
  writes.length = 0
  const { event_id } = await call(path + '/send/m.room.message/a', message('sensitive premise'))
  const rows = writes.filter((k) => k.startsWith(eventPrefix))
  assert.equal(rows.length, 1)
  const head = JSON.parse((await storage.read(root)).data)
  assert.equal(head.position, 3)
  assert.equal(head.rooms.length, 2)
  assert.equal(head.pending, undefined)
  assert.ok(!JSON.stringify(head).includes('sensitive premise'))
  const reader = await app(open())
  reads.length = 0
  assert.equal((await reader(path + '/event/' + event_id)).content.body, 'sensitive premise')
  assert.equal(reads.filter((k) => k.includes('/room-index/')).length, 1)
  const initial = await storage.read(rows[0])
  assert.equal(JSON.parse(initial.data).position, 3)
  await call(path + '/redact/' + event_id + '/b', {})
  const after = await storage.read(rows[0])
  assert.equal(after.version, initial.version + 1)
  assert.ok(!after.data.includes('sensitive premise'))
  assert.deepEqual((await reader(path + '/event/' + event_id)).content, {})
  assert.equal(
    (await call(path + '/send/m.room.message/a', message('replacement'))).event_id,
    event_id,
  )
  assert.equal((await open().recover()).position, 4)
})

test('conversion is explicit and restartable, preserving old pagination, cursors and transaction IDs', async () => {
  const { storage, open } = tracking()
  const call = await app(storage)
  const room = (await call('createRoom', {})).room_id
  const path = 'rooms/' + room + '/send/m.room.message/sample'
  await call(path, message('before conversion'))
  const prior = await storage.read(root)
  const v2 = open()
  assert.equal((await v2.recover()).format, 'legacy')
  assert.deepEqual(await v2.read(root), prior)
  const fault = createEventStorage(
    {
      read: storage.read,
      async compareAndSwap(k, v, d) {
        if (k.startsWith(eventPrefix)) throw Error('Stopped during conversion')
        return storage.compareAndSwap(k, v, d)
      },
    },
    serverName,
  )
  await assert.rejects(fault.migrate(), /Stopped/)
  assert.equal((await open().recover()).format, 'events')
  assert.equal(await v2.migrate(), false)
  const after = await v2.read(root)
  assert.equal(after.version, prior.version)
  assert.deepEqual(JSON.parse(after.data), JSON.parse(prior.data))
  const modern = await app(v2)
  assert.deepEqual((await modern('sync?since=s' + prior.version)).rooms.join, {})
  assert.equal((await modern('rooms/' + room + '/messages?dir=f&limit=1')).chunk.length, 1)
  assert.throws(
    () => createMatrixServer({ storage: v2, serverName: 'other.test', identity: {} }),
    /namespace/,
  )
})

test('a cold restore rejects a missing row, stale index or changed contents without exposing raw data', async () => {
  const { storage, open, writes } = tracking()
  const api = await app(open())
  const room = (await api('createRoom', {})).room_id
  const index = writes.find((k) => k.includes('/room-index/'))
  const saved = await storage.read(index)
  await api('rooms/' + room + '/send/m.room.message/x', message('before'))
  for (const tamper of [
    async (k) => (k.startsWith(eventPrefix) ? undefined : storage.read(k)),
    async (k) => (k === index ? saved : storage.read(k)),
    async (k) =>
      k.startsWith(eventPrefix) ? { version: 1, data: 'confidential' } : storage.read(k),
  ]) {
    const restored = createEventStorage({ ...storage, read: tamper }, serverName)
    await assert.rejects(restored.recover(), {
      message: 'Incomplete or inconsistent Matrix event store',
    })
  }
})

test('one helper can finish a paused writer, then redact its event before the writer resumes', async () => {
  const { storage, open } = tracking()
  const seed = await app(open())
  const room = (await seed('createRoom', {})).room_id
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers()
  const slow = await app(
    createEventStorage(
      {
        read: storage.read,
        async compareAndSwap(k, v, data) {
          if (k.startsWith(eventPrefix)) {
            entered.resolve()
            await resume.promise
          }
          return storage.compareAndSwap(k, v, data)
        },
      },
      serverName,
    ),
  )
  const path = 'rooms/' + room
  const sent = slow(path + '/send/m.room.message/stalled', message('remove this'))
  await entered.promise
  const helper = await app(open())
  const { event_id } = (await helper(path + '/messages?dir=b&limit=1')).chunk[0]
  await helper(path + '/redact/' + event_id + '/remove', {})
  resume.resolve()
  assert.equal((await sent).event_id, event_id)
  assert.deepEqual((await helper(path + '/event/' + event_id)).content, {})
  assert.equal((await open().recover()).position, 3)
})

test('history can grow past the old 8 MiB ceiling without a whole-server write', async () => {
  const { storage, open } = tracking()
  const db = open()
  const call = await app(db)
  const id = (await call('createRoom', {})).room_id
  // Two imported groups. The boundary under test is the storage journal,
  // independent of the much lower Matrix request limit.
  for (let i = 0; i < 2; i++) {
    const { data, version } = await db.read(root)
    const state = JSON.parse(data)
    for (let j = 0; j < 80; j++) {
      const event_id = '$' + i + '-' + j
      state.rooms[0].events.push({
        event_id,
        room_id: id,
        sender: '@alex:events.test',
        type: 'm.room.message',
        origin_server_ts: 1000 + i * 80 + j,
        content: message('x'.repeat(55000)),
      })
      state.positions[event_id] = version + 1
    }
    assert.equal(await db.compareAndSwap(root, version, JSON.stringify(state)), true)
    assert.ok((await storage.read(root)).data.length < 1024)
  }
  assert.ok((await open().read(root)).data.length > 8 * 1024 * 1024)
  await call('rooms/' + id + '/send/m.room.message/last', message('still writable'))
  assert.equal((await open().readRoom(id)).events.at(-1).content.body, 'still writable')
})

test('a definite storage abort can leave the old version in place during journal recovery', async () => {
  const { storage, open } = tracking()
  const aborted = new Set()
  const wrapper = createEventStorage(
    {
      read: storage.read,
      async compareAndSwap(k, v, text) {
        const phase = k.startsWith(eventPrefix)
          ? 'event'
          : k === root && v === 1
            ? 'finalize'
            : undefined
        if (phase && !aborted.has(phase)) {
          aborted.add(phase)
          return false
        }
        return storage.compareAndSwap(k, v, text)
      },
    },
    serverName,
  )
  const client = await app(wrapper)
  const { room_id } = await client('createRoom', {})
  assert.equal((await open().readRoom(room_id)).id, room_id)
  assert.deepEqual([...aborted], ['event', 'finalize'])
})
