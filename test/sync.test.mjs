import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import {
  createDocumentStorage,
  createSQLiteStorage,
  createMatrixServer,
  createMemoryStorage,
} from '../dist/index.js'

const name = 'hospital.example.org'
const identity = {
  authenticate: (id) => ({ id }),
  isActive: (id) => ['alice', 'sam', 'eve'].includes(id),
}
const text = (body) => ({ msgtype: 'm.text', body })

async function host(t, open, overrides = {}) {
  let app, chat, close
  const start = async () => {
    await close?.()
    const instance = await open()
    chat = createMatrixServer({
      identity: { ...identity, ...overrides },
      serverName: name,
      storage: instance.storage,
    })
    app = Fastify()
    await app.register(chat.fastify())
    close = async () => {
      await app.close()
      await instance.close?.()
    }
  }
  await start()
  t.after(() => close())
  const login = async (id) => {
    const device = await chat.exchange(id)
    return async (path, body, status = 200) => {
      const response = await app.inject({
        method: body === undefined ? 'GET' : path.includes('/send/') ? 'PUT' : 'POST',
        url: '/_matrix/client/v3/' + path,
        headers: { authorization: 'Bearer ' + device.access_token },
        payload: body,
      })
      assert.equal(
        response.statusCode,
        status,
        path + ' returned ' + response.statusCode + ' ' + (response.json().errcode ?? ''),
      )
      return response.json()
    }
  }
  return { start, login, server: () => chat }
}

async function conversation(t, open) {
  const { start, login } = await host(t, open)
  const [alice, sam, eve] = await Promise.all(['alice', 'sam', 'eve'].map(login))
  const { room_id: id } = await alice('createRoom', { invite: ['@sam:' + name] })
  const path = 'rooms/' + encodeURIComponent(id)
  const invitation = await sam('sync')
  assert.ok(invitation.rooms.invite[id])
  await sam(path + '/messages?dir=b', undefined, 403)
  await sam('join/' + encodeURIComponent(id), {})
  const initial = await sam('sync?since=' + invitation.next_batch)
  const send = path + '/send/m.room.message/'
  const first = await sam(send + 'a', { ...text('Yes ✅'), sender: '@alice:' + name })
  const second = await alice(send + 'b', text('غدًا?'))
  const since = 'sync?since=' + initial.next_batch
  const before = await sam(since)
  const events = before.rooms.join[id].timeline.events
  assert.deepEqual(
    events.map((e) => e.event_id),
    [first.event_id, second.event_id],
  )
  assert.equal(events[0].sender, '@sam:' + name)
  assert.deepEqual((await sam('sync?since=' + before.next_batch)).rooms.join, {})
  await start()
  assert.deepEqual(await sam(send + 'a', text('lost response retry')), first)
  assert.deepEqual(await sam(since), before)
  assert.deepEqual((await alice(path + '/messages?dir=f&limit=100')).chunk.slice(-2), events)
  assert.deepEqual((await eve('sync')).rooms, { join: {}, invite: {}, leave: {} })
  await eve(path + '/messages?dir=b', undefined, 403)
  const race = await Promise.all([
    sam(send + 'retry', text('one')),
    sam(send + 'retry', text('two')),
  ])
  assert.equal(race[0].event_id, race[1].event_id)
  assert.equal(
    (await sam('sync?since=' + before.next_batch)).rooms.join[id].timeline.events.length,
    1,
  )
  await alice(path + '/kick', { user_id: '@sam:' + name })
  await alice(send + 'later', text('private'))
  const removed = await sam(since)
  assert.equal(removed.rooms.leave[id].timeline.events.length, 1)
  assert.ok(!JSON.stringify(removed).includes('private'))
  await sam(path + '/messages?dir=b', undefined, 403)
}

test('SQLite / Fastify preserves invites, cursors and Unicode across reopen', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'matrix-host-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await conversation(t, () => {
    const db = new DatabaseSync(join(dir, 'server.sqlite'))
    return { storage: createSQLiteStorage(db), close: () => db.close() }
  })
})

for (const [engine, uri] of [
  ['ChimeraDB', process.env.MATRIX_CHIMERA_URI],
  ['MongoDB', process.env.MATRIX_MONGO_URI],
]) {
  test(
    engine + ' / Fastify resumes the same authenticated conversation after restart',
    { skip: !uri },
    async (t) => {
      const { MongoClient } = await import('mongodb')
      const collection = 'pilot_' + randomUUID().replaceAll('-', '')
      t.after(async () => {
        const db = await MongoClient.connect(uri)
        try {
          await db.db().collection(collection).drop()
        } finally {
          await db.close()
        }
      })
      await conversation(t, async () => {
        const db = await MongoClient.connect(uri)
        return {
          storage: createDocumentStorage(db.db().collection(collection)),
          close: () => db.close(),
        }
      })
    },
  )
}

test('sync rechecks device revocation and host policy before exposing new activity', async (t) => {
  let denied = false
  const { login, server } = await host(t, () => ({ storage: createMemoryStorage() }), {
    authorize: (_, request) => !(denied && request.path[0] === 'rooms'),
  })
  const alice = await login('alice')
  const { room_id } = await alice('createRoom', {})
  const initial = await alice('sync')
  const pending = alice('sync?timeout=3000&since=' + initial.next_batch)
  const { event_id } = await alice('rooms/' + room_id + '/send/m.room.message/wake', text('wake'))
  assert.equal((await pending).rooms.join[room_id].timeline.events[0].event_id, event_id)
  denied = true
  assert.deepEqual((await alice('sync')).rooms.join, {})
  assert.deepEqual((await alice('joined_rooms')).joined_rooms, [])
  await alice('rooms/' + room_id + '/messages?dir=f', undefined, 403)
  await alice('sync?since=s9999', undefined, 400)
  const watched = alice(
    'sync?timeout=2000&since=' + (await alice('sync')).next_batch,
    undefined,
    401,
  )
  await new Promise((resolve) => setTimeout(resolve, 30))
  await server().revokeUser('alice')
  assert.equal((await watched).errcode, 'M_UNKNOWN_TOKEN')
})

test('a restored room reloads missed edits and private notices without another write', async (t) => {
  let permitted = true
  const { login } = await host(t, () => ({ storage: createMemoryStorage() }), {
    authorize: (user, { path }) => user !== 'sam' || path[0] !== 'rooms' || permitted,
  })
  const alice = await login('alice')
  const sam = await login('sam')
  const { room_id: id } = await alice('createRoom', { invite: ['@sam:' + name] })
  await sam('join/' + encodeURIComponent(id), {})
  const send = 'rooms/' + encodeURIComponent(id) + '/send/m.room.message/'
  const { event_id } = await alice(send + 'first', text('Coffee?'))
  await sam(send + 'reply', { ...text('Yes'), 'm.relates_to': { 'm.in_reply_to': { event_id } } })
  const initial = await sam('sync')
  permitted = false
  const edit = await alice(send + 'changed', {
    ...text('* Dinner?'),
    'm.new_content': text('Dinner?'),
    'm.relates_to': { rel_type: 'm.replace', event_id },
  })
  const hidden = await sam('sync?since=' + initial.next_batch)
  assert.equal(hidden['org.mieweb.superchat.reset'], true)
  assert.deepEqual(hidden.rooms.join, {})
  assert.deepEqual(hidden.account_data.events, [])
  assert.ok(!JSON.stringify(hidden).includes(id))
  permitted = true
  const recovered = await sam('sync?since=' + hidden.next_batch)
  assert.equal(recovered['org.mieweb.superchat.reset'], true)
  assert.equal(recovered.rooms.join[id].timeline.events.at(-1).event_id, edit.event_id)
  assert.equal(recovered.account_data.events[0].content.edit_id, edit.event_id)
  const repeat = await sam('sync?since=' + recovered.next_batch)
  assert.deepEqual(repeat.rooms.join, {})
  assert.deepEqual(repeat.account_data.events, [])
})
