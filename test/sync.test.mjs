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
  const endpoint = 'user/' + encodeURIComponent('@sam:' + name) + '/filter'
  const filter = { room: { timeline: { limit: 2 } } }
  const { filter_id } = await sam(endpoint, filter)
  const before = await sam(since)
  const events = before.rooms.join[id].timeline.events
  assert.deepEqual(
    events.map((e) => e.event_id),
    [first.event_id, second.event_id],
  )
  assert.equal(events[0].sender, '@sam:' + name)
  assert.deepEqual((await sam('sync?since=' + before.next_batch)).rooms.join, {})
  await start()
  assert.deepEqual(await sam(endpoint + '/' + filter_id), filter)
  assert.deepEqual(await sam(since + '&filter=' + filter_id), before)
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
  const zero = encodeURIComponent(JSON.stringify({ room: { timeline: { limit: 0 } } }))
  const left = (await sam(since + '&filter=' + zero)).rooms.leave[id]
  assert.deepEqual(left.timeline, { events: [], limited: true })
  assert.deepEqual(left.state.events, removed.rooms.leave[id].timeline.events)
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

test('SDK startup reads only authenticated capabilities and the empty push ruleset', async (t) => {
  let blocked = false
  const { login, server } = await host(t, () => ({ storage: createMemoryStorage() }), {
    authorize: () => !blocked,
  })
  const alice = await login('alice')
  for (const path of ['capabilities', 'pushrules/']) {
    const response = await server().handle(new Request('https://local/_matrix/client/v3/' + path))
    assert.equal(response.status, 401)
  }
  const { capabilities } = await alice('capabilities')
  assert.equal(capabilities['m.change_password'].enabled, false)
  assert.deepEqual(capabilities['m.room_versions'], {
    default: '12',
    available: { 12: 'unstable' },
  })
  assert.deepEqual(await alice('pushrules/'), {
    global: { override: [], content: [], room: [], sender: [], underride: [] },
  })
  await alice('pushrules/', {}, 404)
  blocked = true
  await alice('capabilities', undefined, 403)
  await alice('pushrules/', undefined, 403)
})

test('saved SDK filters belong to one account and survive a host restart', async (t) => {
  const storage = createMemoryStorage()
  const { start, login } = await host(t, () => ({ storage }))
  const [alice, sam] = await Promise.all(['alice', 'sam'].map(login))
  const path = 'user/' + encodeURIComponent('@alice:' + name) + '/filter'
  const { filter_id } = await alice(path, {})
  assert.ok(filter_id && !filter_id.startsWith('{'))
  assert.deepEqual(await alice(path, {}), { filter_id })
  await start()
  const secondDevice = await login('alice')
  assert.deepEqual(await secondDevice(path + '/' + filter_id), {})
  await secondDevice('sync?filter=' + filter_id)
  await sam(path, {}, 403)
  await sam(path + '/' + filter_id, undefined, 403)
  await sam('user/@sam:' + name + '/filter/' + filter_id, undefined, 404)
  await sam('sync?filter=' + filter_id, undefined, 400)
  await alice(path + '/missing', undefined, 404)
  await alice('sync?filter=missing', undefined, 400)
})

test('inline and saved limits retain state and a working pagination boundary', async (t) => {
  const { login } = await host(t, () => ({ storage: createMemoryStorage() }))
  const alice = await login('alice')
  const { room_id: id } = await alice('createRoom', {})
  const path = 'rooms/' + encodeURIComponent(id)
  const send = path + '/send/m.room.message/'
  const first = await alice(send + 'a', text('Hello'))
  const second = await alice(send + 'b', text('World'))
  const filter = { room: { timeline: { limit: 1 } } }
  const { filter_id } = await alice('user/@alice:' + name + '/filter', filter)
  const inline = encodeURIComponent(JSON.stringify(filter))
  const result = await alice('sync?filter=' + inline)
  assert.deepEqual(await alice('sync?filter=' + filter_id), result)
  const { state, timeline } = result.rooms.join[id]
  assert.ok(state.events.some((event) => event.type === 'm.room.member'))
  assert.equal(timeline.limited, true)
  assert.deepEqual(
    timeline.events.map((event) => event.event_id),
    [second.event_id],
  )
  const page = await alice(path + '/messages?dir=b&from=' + timeline.prev_batch + '&limit=1')
  assert.equal(page.chunk[0].event_id, first.event_id)
  await alice(send + 'c', text('Three'))
  const last = await alice(send + 'd', text('Four'))
  const update = await alice('sync?filter=' + filter_id + '&since=' + result.next_batch)
  assert.deepEqual(
    update.rooms.join[id].timeline.events.map((e) => e.event_id),
    [last.event_id],
  )
  const empty = encodeURIComponent(JSON.stringify({ room: { timeline: { limit: 0 } } }))
  assert.deepEqual((await alice('sync?filter=' + empty)).rooms.join[id].timeline.events, [])
})

test('unsupported or malformed filters cannot silently return the full timeline', async (t) => {
  const { login } = await host(t, () => ({ storage: createMemoryStorage() }))
  const alice = await login('alice')
  for (const value of [
    { event_fields: [] },
    { room: null },
    { room: { rooms: [] } },
    { room: { timeline: { types: [] } } },
    ...[-1, 1.5, 101, '8', null].map((limit) => ({ room: { timeline: { limit } } })),
  ]) {
    await alice('user/@alice:' + name + '/filter', value, 400)
    await alice('sync?filter=' + encodeURIComponent(JSON.stringify(value)), undefined, 400)
  }
  await alice('sync?filter=%7Bbad', undefined, 400)
  await alice('sync?filter=&filter=%7B%7D', undefined, 400)
})
