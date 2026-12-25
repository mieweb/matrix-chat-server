import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createDocumentStorage, createMatrixServer, createSQLiteStorage } from '../dist/index.js'

const serverName = 'local.test'
const alice = '@alice:local.test'
const sam = '@sam:local.test'
const roomId = '!local'
const roomsKey = serverName + '/rooms'
const text = (body) => ({ msgtype: 'm.text', body })

// Minimal pre-notice document from the ad6aa85 format. Keep this fixture
// independent of the current writer so a format change cannot update it silently.
function legacyRoom() {
  const events = [
    {
      event_id: '$local',
      type: 'm.room.create',
      state_key: '',
      content: { room_version: '12', 'm.federate': false },
    },
    { event_id: '$a', type: 'm.room.member', state_key: alice, content: { membership: 'join' } },
    {
      event_id: '$s',
      type: 'm.room.member',
      sender: sam,
      state_key: sam,
      content: { membership: 'join' },
    },
    { event_id: '$question', type: 'm.room.message', content: text('Coffee?') },
    {
      event_id: '$reply',
      type: 'm.room.message',
      sender: sam,
      content: {
        ...text('Yes'),
        'm.relates_to': { 'm.in_reply_to': { event_id: '$question' } },
      },
    },
  ].map((event, i) => ({ room_id: roomId, sender: alice, origin_server_ts: 1000 + i, ...event }))
  return {
    rooms: [{ id: roomId, creator: alice, events }],
    positions: { $local: 1, $a: 1, $s: 2, $question: 3, $reply: 4 },
    transactions: {},
  }
}

async function request(chat, device, path, body, status = 200) {
  const response = await chat.handle(
    new Request('https://local.test/_matrix/client/v3/' + path, {
      method: body ? 'PUT' : 'GET',
      headers: { authorization: 'Bearer ' + device.access_token },
      body: JSON.stringify(body),
    }),
  )
  assert.equal(response.status, status)
  return response.json()
}

const legacyData = JSON.stringify(legacyRoom())

async function drill(storage, restore, reopen) {
  const deliveries = []
  const start = (storage) =>
    createMatrixServer({
      serverName,
      storage,
      identity: { authenticate: (id) => ({ id }), isActive: () => true },
      push: { subscribed: (id) => id === sam, deliver: async (notice) => deliveries.push(notice) },
    })
  const app = start(storage)
  const author = await app.exchange('alice')
  const reader = await app.exchange('sam')
  const retired = await app.exchange('former')
  await app.revokeUser('former', { retire: true })

  const original = await request(app, reader, 'sync')
  assert.equal(original.next_batch, 's4')
  assert.deepEqual(original.rooms.join[roomId].timeline.events, legacyRoom().rooms[0].events)
  assert.deepEqual(original.account_data.events, [])
  assert.equal(await app.deliverPending(), 0)
  const path = 'rooms/' + roomId + '/send/m.room.message/edit-1'
  const edit = {
    ...text('* Lunch?'),
    'm.new_content': text('Lunch?'),
    'm.relates_to': { rel_type: 'm.replace', event_id: '$question' },
  }
  const saved = await request(app, author, path, edit)
  const before = await request(app, reader, 'sync')
  const [pending] = JSON.parse((await storage.read(roomsKey)).data).notices
  assert.ok(pending.pending && pending.deliveryId)
  assert.equal(deliveries.length, 0)

  const recovered = start(await restore())
  assert.deepEqual(await request(recovered, reader, 'account/whoami'), {
    user_id: sam,
    device_id: reader.device_id,
  })
  assert.deepEqual(await request(recovered, reader, 'sync'), before)
  assert.deepEqual(await request(recovered, author, path, edit), saved)
  const delta = await request(recovered, reader, 'sync?since=' + original.next_batch)
  assert.deepEqual(
    delta.rooms.join[roomId].timeline.events.map((e) => e.event_id),
    [saved.event_id],
  )
  assert.equal(delta.account_data.events[0].content.edit_id, saved.event_id)
  await request(recovered, retired, 'account/whoami', undefined, 401)
  await assert.rejects(recovered.exchange('former'), { errcode: 'M_UNKNOWN_TOKEN' })

  assert.equal(await recovered.deliverPending(), 1)
  assert.deepEqual(deliveries, [
    { deliveryId: pending.deliveryId, roomId, editId: saved.event_id, recipient: sam },
  ])
  assert.equal(await start(await reopen()).deliverPending(), 0)
  assert.equal(deliveries.length, 1)
}

test('SQLite upgrades pre-notice rooms and restores outstanding delivery from a WAL snapshot', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'matrix-recovery-'))
  const snapshot = join(dir, 'backup.sqlite')
  const restored = join(dir, 'restored.sqlite')
  let db = new DatabaseSync(join(dir, 'original.sqlite'))
  t.after(async () => {
    if (db.isOpen) db.close()
    await rm(dir, { recursive: true, force: true })
  })
  db.exec('PRAGMA journal_mode=WAL')
  const storage = createSQLiteStorage(db)
  db.prepare('INSERT INTO matrix_state (id, version, data) VALUES (?, 4, ?)').run(
    roomsKey,
    legacyData,
  )
  const reopen = () => {
    db.close()
    db = new DatabaseSync(restored)
    return createSQLiteStorage(db)
  }
  await drill(
    storage,
    async () => {
      await backup(db, snapshot)
      await copyFile(snapshot, restored)
      const copy = reopen()
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
      return copy
    },
    reopen,
  )
})

// Writes are paused for the whole copy. Preserve versions and keys verbatim.
async function copyCollection(source, target) {
  const rows = await source.find({}).toArray()
  for (const row of rows) assert.ok((await target.insertOne(row)).acknowledged)
  const copied = await target.find({}).toArray()
  const byKey = (rows) => new Map(rows.map((row) => [row._id, row]))
  assert.equal(copied.length, rows.length)
  assert.deepEqual(byKey(copied), byKey(rows))
}

for (const [engine, variable] of [
  ['MongoDB', 'MATRIX_MONGO_URI'],
  ['MIE ChimeraDB', 'MATRIX_CHIMERA_URI'],
]) {
  const uri = process.env[variable]
  test(
    engine + ' upgrades pre-notice rooms and restores outstanding delivery from a collection copy',
    { skip: !uri && 'Set ' + variable + ' to run' },
    async (t) => {
      const { MongoClient } = await import('mongodb')
      const prefix = 'recovery_' + randomUUID().replaceAll('-', '')
      const client = await MongoClient.connect(uri)
      const collections = ['original', 'backup', 'restored'].map((name) =>
        client.db().collection(prefix + '_' + name),
      )
      const [original, snapshot, restored] = collections
      let reader
      t.after(async () => {
        await reader?.close()
        try {
          await Promise.all(collections.map((collection) => collection.drop()))
        } finally {
          await client.close()
        }
      })
      const reopen = async () => {
        await reader?.close()
        reader = await MongoClient.connect(uri)
        return createDocumentStorage(reader.db().collection(restored.collectionName))
      }
      await original.insertOne({ _id: roomsKey, version: 4, data: legacyData })
      await drill(
        createDocumentStorage(original),
        async () => {
          await copyCollection(original, snapshot)
          await copyCollection(snapshot, restored)
          return reopen()
        },
        reopen,
      )
    },
  )
}
