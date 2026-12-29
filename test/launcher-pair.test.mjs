import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createMatrixServer } from '../dist/index.js'
import { authorization } from '../dist/federation/signing.js'
import {
  CONTEXT,
  RECONFIRM,
  contextFor,
  projectTimeline,
  reconfirmationFor,
} from '../dist/revisions.js'
import { credentials } from '../cli/network.mjs'
import { openProfile } from '../cli/profile.mjs'
import { createPairing } from '../cli/pair.mjs'

async function install(t, user, autoRetry = false) {
  const dataDir = mkdtempSync(join(tmpdir(), 'matrix-pair-'))
  const { tls } = credentials(dataDir, { address: '127.0.0.1' })
  const tlsCert = tls.cert
  const h = { paths: [], rooms: new Map() }
  async function listen() {
    h.listener = createServer(tls, async (req, res) => {
      h.paths.push(req.url)
      const response = await h.pairing.handle(
        new Request(h.endpoint + req.url, {
          method: req.method,
          headers: req.headers,
          ...(req.method === 'PUT' && { body: req, duplex: 'half' }),
        }),
      )
      if (h.lose && req.url.includes(h.lose) && response.ok) {
        h.lose = null
        res.writeHead(503).end()
        return
      }
      res.writeHead(response.status).end(await response.text())
    })
    await new Promise((resolve) => h.listener.listen(0, '127.0.0.1', resolve))
    h.endpoint = 'https://127.0.0.1:' + h.listener.address().port
  }
  async function close() {
    await h.pairing?.close()
    h.profile?.close()
  }
  t.after(async () => {
    await close()
    h.listener.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const snapshot = join(dataDir, 'snapshot.sqlite')
  h.snapshot = () => backup(h.profile.db, snapshot)
  h.restart = async ({ move = false, restore = false } = {}) => {
    await close()
    if (restore) copyFileSync(snapshot, join(dataDir, 'chat.sqlite'))
    if (!h.listener || move) {
      h.listener?.close()
      await listen()
    }
    h.profile = openProfile({ dataDir, mode: 'anon' })
    const { serverName, storage } = h.profile
    const identity = {
      authenticate: (id) => ({ id }),
      isActive: (id) => [user, 'other'].includes(id),
    }
    h.pairing = await createPairing({
      ...h.profile,
      tlsCert,
      endpoint: h.endpoint,
      autoRetry,
      makeServer: (federation) => createMatrixServer({ serverName, storage, identity, federation }),
      onRoom: (room) => h.rooms.set(room.id, room),
    })
    const session = await h.pairing.server.exchange(user)
    h.userId = session.user_id
    h.command = (action, options) =>
      h.pairing.command(action, { userId: h.userId, name: user, ...options })
    h.api = async (path, method = 'GET', data, status = 200, token = session.access_token) => {
      const response = await h.pairing.server.handle(
        new Request('http://local/_matrix/client/v3/' + path, {
          method,
          headers: { authorization: 'Bearer ' + token },
          body: JSON.stringify(data),
        }),
      )
      const result = await response.json()
      assert.equal(response.status, status, path + ' ' + JSON.stringify(result))
      return result
    }
  }
  await h.restart()
  return h
}

async function prepare(a, b) {
  const offer = await a.command('pair')
  const answer = await b.command('connect', { code: offer.code })
  const accepted = await a.command('accept', { code: answer.code })
  assert.equal(accepted.roomId, offer.roomId)
  assert.equal(accepted.fingerprint, answer.fingerprint)
  assert.notEqual(accepted.peerFingerprint, answer.peerFingerprint)
  return { offer, answer, fingerprint: answer.fingerprint, roomId: offer.roomId }
}
async function link(a, b) {
  const { fingerprint, roomId } = await prepare(a, b)
  await b.command('approve', { fingerprint })
  await a.command('approve', { fingerprint })
  assert.equal((await b.command('retry')).state, 'linked')
  assert.equal((await a.command('retry')).state, 'linked')
  return roomId
}
const text = (body) => ({ msgtype: 'm.text', body })
const path = (id) => 'rooms/' + encodeURIComponent(id) + '/'
const send = async (h, id, data, type = 'm.room.message', status = 200) =>
  (await h.api(path(id) + 'send/' + type + '/' + randomUUID(), 'PUT', data, status)).event_id
const view = async (h, id) =>
  projectTimeline(id, (await h.api(path(id) + 'messages?dir=f&limit=100')).chunk)
const edit = (id, body) => ({
  ...text('* ' + body),
  'm.new_content': text(body),
  'm.relates_to': { rel_type: 'm.replace', event_id: id },
})

test('a signed proposal requires matching local approvals before either listener can exchange events', async (t) => {
  const a = await install(t, 'alice'),
    b = await install(t, 'bob')
  const { offer, fingerprint } = await prepare(a, b)
  await assert.rejects(a.command('approve', { fingerprint: 'wrong' }))
  assert.equal(
    (await a.pairing.handle(new Request(a.endpoint + '/_matrix/key/v2/server'))).status,
    404,
  )
  assert.deepEqual([a.paths.length, b.paths.length], [0, 0])
  await a.command('decline')
  await b.command('decline')
  await b.restart()
  await assert.rejects(b.command('connect', { code: offer.code }), /already used/)
  const next = await a.command('pair')
  const packet = JSON.parse(Buffer.from(next.code, 'base64url').toString())
  packet.body.actor.key = Buffer.alloc(32, 3).toString('base64').slice(0, -1)
  await assert.rejects(
    b.command('connect', { code: Buffer.from(JSON.stringify(packet)).toString('base64url') }),
  )
  const extra = await b.command('connect', { code: next.code })
  await b.command('approve', { fingerprint: extra.fingerprint })
  t.mock.method(Date, 'now', () => next.expires + 1)
  assert.equal((await b.command('status')).state, 'disabled')
  await assert.rejects(b.command('connect', { code: next.code }))
  assert.equal((await a.command('status')).state, 'disabled')
  assert.deepEqual([a.paths.length, b.paths.length], [0, 0])
})

test('a countersigned Matrix invitation survives a restart after the pairing code expires', async (t) => {
  const a = await install(t, 'alice'),
    b = await install(t, 'bob')
  const { offer, fingerprint, roomId } = await prepare(a, b)
  await a.command('approve', { fingerprint })
  await b.command('approve', { fingerprint })
  // Commit the invitation on both servers, then stop before either launcher
  // can record the completed exchange in its supervised peer record.
  await a.pairing.server.federation.rooms.membership.invite(roomId, a.userId, b.userId)
  t.mock.method(Date, 'now', () => offer.expires + 1)
  await a.restart()
  await b.restart()
  assert.equal((await b.command('retry')).state, 'linked')
  assert.equal((await a.command('retry')).state, 'linked')
  assert.deepEqual((await b.api('joined_rooms')).joined_rooms, [roomId])
})

for (const outcome of ['declined', 'unreachable', 'rejected by an online server']) {
  test('a fresh pair is possible after an invitation expires (' + outcome + ')', async (t) => {
    const a = await install(t, 'alice'),
      b = await install(t, 'bob'),
      c = await install(t, 'carol')
    // An unrelated pairing lets Bob answer key requests even after declining.
    const online = outcome === 'rejected by an online server'
    if (online) await link(c, b)
    const { offer, fingerprint, roomId } = await prepare(a, b)
    if (online) await b.command('decline')
    const start = b.paths.length
    if (outcome === 'unreachable') await new Promise((resolve) => b.listener.close(resolve))
    await a.command('approve', { fingerprint })
    if (outcome === 'declined') await b.command('decline')
    assert.equal(
      b.paths.slice(start).some((path) => path.includes('/invite/')),
      online,
    )
    t.mock.method(Date, 'now', () => offer.expires + 1)
    await a.restart()
    assert.equal((await a.command('status')).state, 'disabled')
    await assert.rejects(a.command('retry'))
    assert.notEqual((await prepare(a, c)).roomId, roomId)
  })
}

test('a lost invite acknowledgement recovers the same room after expiry and restart', async (t) => {
  const a = await install(t, 'alice'),
    b = await install(t, 'bob')
  const { offer, fingerprint, roomId } = await prepare(a, b)
  await b.command('approve', { fingerprint })
  b.lose = '/invite/'
  await a.command('approve', { fingerprint })
  assert.equal(b.lose, null)
  const invites = await b.pairing.server.federation.rooms.membership.invites(b.userId)
  assert.deepEqual(
    invites.map((invite) => invite.room_id),
    [roomId],
  )
  // A later failed key check cannot rule out that earlier countersignature.
  await b.pairing.close()
  await a.command('retry')
  t.mock.method(Date, 'now', () => offer.expires + 1)
  await a.restart()
  await b.restart()
  // Recovery can only retry the invitation until the guest countersigns it.
  assert.equal(
    (await a.pairing.handle(new Request(a.endpoint + '/_matrix/key/v2/server'))).status,
    404,
  )
  await a.command('retry')
  assert.equal((await b.command('retry')).state, 'linked')
  assert.equal((await a.command('retry')).state, 'linked')
  assert.deepEqual((await b.api('joined_rooms')).joined_rooms, [roomId])
})

test('two SQLite profiles recover a lost join, preserve split replies and exchange author-only confirmations', async (t) => {
  const a = await install(t, 'alice'),
    b = await install(t, 'bob')
  const privateId = (
    await a.api('createRoom', 'POST', { creation_content: { 'm.federate': false } })
  ).room_id
  await send(a, privateId, text('private'))
  const { fingerprint, roomId: id } = await prepare(a, b)
  await b.command('approve', { fingerprint })
  assert.equal(a.paths.length, 0)
  a.lose = 'send_join'
  await a.command('approve', { fingerprint })
  assert.equal((await b.command('retry')).state, 'blocked')
  await b.restart()
  assert.equal((await b.command('retry')).state, 'linked')
  assert.equal((await a.command('retry')).state, 'linked')
  const attempts = a.paths.filter((p) => p.includes('send_join'))
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0], attempts[1])
  assert.equal(a.rooms.get(id).peerId, b.userId)
  assert.deepEqual((await b.api('joined_rooms')).joined_rooms, [id])
  assert.equal(await b.profile.storage.readRoom(privateId), undefined)
  const token = (await b.pairing.server.exchange('other')).access_token
  await b.api(path(id) + 'messages?dir=f', 'GET', undefined, 403, token)
  await b.api('join/' + encodeURIComponent(id), 'POST', {}, 403, token)
  const uri = '/_matrix/federation/v1/timestamp_to_event/' + encodeURIComponent(id) + '?ts=0&dir=f'
  const header = authorization(
    { origin: 'third.localhost', destination: a.profile.serverName, method: 'GET', uri },
    { keyId: 'ed25519:chat', privateKey: generateKeyPairSync('ed25519').privateKey },
  )
  assert.equal(
    (await a.pairing.handle(new Request(a.endpoint + uri, { headers: { authorization: header } })))
      .status,
    401,
  )

  const question = await send(a, id, { ...text('Coffee?'), [CONTEXT]: [] })
  await a.command('retry')
  await b.command('pause')
  await send(a, id, edit(question, 'Cover my shift?'))
  const context = contextFor(await view(b, id), question)
  const replies = []
  for (const body of ['Yes', 'I’m in', 'Absolutely'])
    replies.push(await send(b, id, { ...text(body), [CONTEXT]: context }))
  assert.equal((await b.command('status')).pending, 3)
  assert.equal((await a.command('retry')).state, 'blocked')
  await b.restart()
  assert.equal((await b.command('status')).state, 'paused')
  await b.command('resume')
  await a.command('retry')
  await b.command('retry')
  const messages = await view(b, id)
  assert.deepEqual(messages, await view(a, id))
  assert.ok(messages.slice(1).every((row) => row.metadata.review === 'needs_review'))
  const one = reconfirmationFor(messages, replies.slice(0, 1))
  await send(a, id, one, RECONFIRM, 409)
  await send(b, id, one, RECONFIRM)
  await send(b, id, reconfirmationFor(messages, replies.slice(1)), RECONFIRM)
  const latest = await send(b, id, {
    ...text('I can cover'),
    [CONTEXT]: contextFor(messages, question),
  })
  await b.command('retry')
  await a.command('retry')
  const result = await view(a, id)
  assert.deepEqual(result, await view(b, id))
  assert.deepEqual(
    result
      .filter((row) => row.metadata.review === 'reconfirmed')
      .map((row) => row.id)
      .sort(),
    replies.sort(),
  )
  assert.equal(result.find((row) => row.id === latest).metadata.review, 'current')
  assert.equal((await b.command('status')).pending, 0)
  assert.equal(result.length, 5)
})

test('changed addresses require fresh approvals, removal revokes membership and unpairing disables traffic', async (t) => {
  const a = await install(t, 'alice'),
    b = await install(t, 'bob')
  const id = await link(a, b)
  const old = b.endpoint
  const original = b.userId
  await b.restart({ move: true })
  assert.notEqual(b.endpoint, old)
  assert.equal(b.userId, original)
  assert.equal((await b.command('status')).state, 'address-changed')
  assert.equal(await link(a, b), id)
  await send(a, id, text('New address'))
  await a.command('retry')
  assert.equal((await view(b, id))[0].text, 'New address')
  await b.command('pause')
  await assert.rejects(a.command('remove', { userId: '@other:' + a.profile.serverName }))
  await a.command('remove')
  await b.command('resume')
  await a.command('retry')
  assert.equal((await b.command('retry')).state, 'removed')
  await b.api(path(id) + 'messages?dir=f', 'GET', undefined, 403)
  await b.command('disconnect')
  await b.restart()
  assert.equal((await b.command('status')).state, 'disabled')
  assert.equal(
    (await b.pairing.handle(new Request(b.endpoint + '/_matrix/key/v2/server'))).status,
    404,
  )
  const { code } = await a.command('pair')
  await assert.rejects(b.command('connect', { code }), /revoked/)
})

test('repair recovers acknowledged edits after a verified local snapshot restore with an empty queue', async (t) => {
  const a = await install(t, 'alice'),
    b = await install(t, 'bob')
  const id = await link(a, b)
  const question = await send(a, id, text('Coffee?'))
  await a.command('retry')
  await b.snapshot()
  const change = await send(a, id, edit(question, 'Cover my shift?'))
  assert.equal((await a.command('retry')).pending, 0)
  assert.equal((await view(b, id))[0].metadata.revisionId, change)
  await b.restart({ restore: true })
  assert.equal((await view(b, id))[0].metadata.revisionId, question)
  assert.equal((await b.command('retry')).state, 'linked')
  assert.deepEqual(await view(b, id), await view(a, id))
  assert.equal((await view(b, id))[0].metadata.revisionId, change)
  const events = (await b.profile.storage.readRoom(id)).events
  assert.equal(events.filter((event) => event.event_id === change).length, 1)
})

test('the scheduled worker exchanges messages without manual retry or any browser guest', async (t) => {
  const a = await install(t, 'alice', true)
  const b = await install(t, 'bob', true)
  const { fingerprint, roomId } = await prepare(a, b)
  await b.command('approve', { fingerprint })
  await a.command('approve', { fingerprint })
  async function waitFor(check) {
    const deadline = Date.now() + 15_000
    while (!(await check())) {
      assert.ok(Date.now() < deadline, 'Timed out waiting for automatic Matrix delivery')
      await delay(100)
    }
  }
  await waitFor(() => a.rooms.has(roomId) && b.rooms.has(roomId))
  const id = await send(a, roomId, text('Automatic delivery'))
  await waitFor(async () => (await view(b, roomId))[0]?.id === id)
  assert.ok(a.paths.some((p) => p.includes('/send_join/')))
  assert.ok(b.paths.some((p) => p.includes('/v1/send/')))
})

test('the single-pair profile migration preserves the room, pause and original privacy terms', async (t) => {
  const a = await install(t, 'alice'),
    b = await install(t, 'bob')
  const roomId = await link(a, b)
  const { db } = a.profile
  const legacy = JSON.parse(db.prepare('SELECT data FROM launcher_links').get().data)
  delete legacy.introductions
  delete legacy.contacts
  legacy.paused = true
  db.exec(
    'CREATE TABLE launcher_pair (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT); DROP TABLE launcher_links',
  )
  db.prepare('INSERT INTO launcher_pair VALUES (1,?)').run(JSON.stringify(legacy))
  await a.restart()
  assert.equal((await a.command('status')).state, 'paused')
  assert.equal((await a.command('resume')).roomId, roomId)
  const migrated = JSON.parse(a.profile.db.prepare('SELECT data FROM launcher_links').get().data)
  assert.ok(!migrated.introductions)
  await send(a, roomId, text('After upgrade'))
  await a.command('retry')
  assert.equal((await view(b, roomId))[0].text, 'After upgrade')
})
