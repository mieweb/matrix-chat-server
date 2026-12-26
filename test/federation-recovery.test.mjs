import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  createEventStorage,
  createMatrixServer,
  createSQLiteStorage,
  federationPublicKey,
  verifyFederationRestore,
} from '../dist/index.js'
import { replayArchive } from '../examples/replay/archive.mjs'

const serverName = 'restore.test'
const key = () => ({ keyId: 'ed25519:one', privateKey: generateKeyPairSync('ed25519').privateKey })

async function request(chat, session, path, body, status = 200) {
  const result = await chat.handle(
    new Request('https://' + serverName + '/_matrix/client/v3/' + path, {
      method: body ? 'PUT' : 'GET',
      headers: { authorization: 'Bearer ' + session.access_token },
      body: JSON.stringify(body),
    }),
  )
  assert.equal(result.status, status)
  return result.json()
}

test('offline SQLite restore checks the signer before recovering a redaction, revocation and queued edit notice', async (t) => {
  // Save the public pin before enrollment, independently of the database backup.
  const signer = key()
  const expected = { keyId: signer.keyId, publicKey: federationPublicKey(signer) }
  const peers = [
    { serverName: 'peer.test', keyId: 'ed25519:one', publicKey: federationPublicKey(key()) },
  ]
  const deliveries = []
  const start = (storage, requireExistingIdentity) =>
    createMatrixServer({
      serverName,
      storage,
      identity: { authenticate: (id) => ({ id }), isActive: () => true },
      federation: { signer, peers, requireExistingIdentity, rooms: true, dynamicMembership: true },
      push: { subscribed: () => true, deliver: (notice) => deliveries.push(notice) },
    })
  const dir = mkdtempSync(join(tmpdir(), 'matrix-federation-restore-'))
  const snapshot = join(dir, 'snapshot.sqlite')
  let db = new DatabaseSync(join(dir, 'source.sqlite'))
  t.after(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  db.exec('PRAGMA journal_mode=WAL')
  const base = createSQLiteStorage(db)
  const head = serverName + '/rooms'
  let interrupt = false
  const live = start(
    createEventStorage(
      {
        read: base.read,
        async compareAndSwap(address, version, data) {
          const won = await base.compareAndSwap(address, version, data)
          if (won && interrupt && address === head)
            throw new Error('Stopped after the journal commit')
          return won
        },
      },
      serverName,
    ),
    false,
  )
  await live.federation.ready()
  const { roomId, events } = await replayArchive(live, {
    schema: 'superchat/v1',
    title: 'Restore',
    participants: ['alex', 'sam'].map((id) => ({ id, name: id })),
    actions: [
      { actorId: 'alex', command: { type: 'send', text: 'Coffee?' } },
      { actorId: 'sam', command: { type: 'send', text: 'Yes' } },
      { actorId: 'alex', command: { type: 'edit', messageId: '1', text: 'Lunch?' } },
      { actorId: 'alex', command: { type: 'send', text: 'Erase this note' } },
    ],
  })
  const alex = await live.exchange('alex')
  const sam = await live.exchange('sam')
  const revoked = await live.exchange('former')
  await live.revokeUser('former')
  const editId = events.at(-2).event_id
  const noteId = events.at(-1).event_id
  const redact =
    'rooms/' + encodeURIComponent(roomId) + '/redact/' + encodeURIComponent(noteId) + '/remove'
  interrupt = true
  await request(live, alex, redact, {}, 500)
  await backup(db, snapshot)
  db.close()

  db = new DatabaseSync(snapshot)
  const restored = createSQLiteStorage(db)
  const storage = createEventStorage(restored, serverName)
  const erasedText = db.prepare('SELECT 1 FROM matrix_state WHERE instr(data, ?) LIMIT 1')
  assert.ok(erasedText.get('Erase this note'))
  const journal = await restored.read(head)
  const { pending, notices } = JSON.parse(journal.data)
  assert.ok(pending.length && notices[0].pending)
  // A queue inspection, invite list or client read can otherwise help a
  // crashed writer before the restored identity has been checked.
  let writes = 0
  const unbound = start(
    createEventStorage(
      {
        read: (key) =>
          key === serverName + '/federation/identity'
            ? Promise.resolve(undefined)
            : restored.read(key),
        compareAndSwap(...args) {
          writes++
          return restored.compareAndSwap(...args)
        },
      },
      serverName,
    ),
    true,
  )
  await assert.rejects(unbound.federation.pending(), /identity mismatch/)
  await assert.rejects(
    unbound.federation.rooms.membership.invites(sam.user_id),
    /identity mismatch/,
  )
  await assert.rejects(unbound.deliverPending(), /identity mismatch/)
  await request(unbound, sam, 'sync', undefined, 500)
  assert.equal(writes, 0)
  assert.deepEqual(await restored.read(head), journal)

  await verifyFederationRestore({ serverName, storage, signer, expected })
  assert.deepEqual(await restored.read(head), journal)
  assert.equal((await storage.recover()).events, events.length + 1)
  assert.equal(JSON.parse((await restored.read(head)).data).pending, undefined)
  assert.equal(erasedText.get('Erase this note'), undefined)
  assert.deepEqual(deliveries, [])

  const chat = start(storage, true)
  await chat.federation.ready()
  await request(chat, revoked, 'account/whoami', undefined, 401)
  const sync = await request(chat, sam, 'sync')
  const history = sync.rooms.join[roomId].timeline.events
  assert.deepEqual(history.find((e) => e.event_id === noteId).content, {})
  assert.doesNotMatch(JSON.stringify(sync), /Erase this note/)
  assert.deepEqual(await request(chat, alex, redact, {}), { event_id: history.at(-1).event_id })
  assert.deepEqual(
    sync.account_data.events.map((e) => e.content.edit_id),
    [editId],
  )
  assert.equal(await chat.deliverPending(), 1)
  assert.deepEqual(deliveries, [
    { deliveryId: notices[0].deliveryId, roomId, editId, recipient: sam.user_id },
  ])
  assert.equal(await chat.deliverPending(), 0)
})
