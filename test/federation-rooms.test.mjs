import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import {
  createEventStorage,
  createMemoryStorage,
  createMatrixServer,
  federationPublicKey,
} from '../dist/index.js'
import { sharedRooms } from '../dist/federation/shared-rooms.js'
import { outbox } from '../dist/federation/outbox.js'
import { authorization } from '../dist/federation/signing.js'
import { signPdu, eventId } from '../dist/federation/pdu.js'
import {
  CONTEXT,
  RECONFIRM,
  contextFor,
  projectTimeline,
  reconfirmationFor,
} from '../dist/revisions.js'

const text = (body) => ({ msgtype: 'm.text', body })
const route = '/_matrix/client/v3/'
function host(serverName, id) {
  const signer = { keyId: 'ed25519:rooms', privateKey: generateKeyPairSync('ed25519').privateKey }
  const pin = { serverName, keyId: signer.keyId, publicKey: federationPublicKey(signer) }
  return { serverName, id, signer, pin, user: '@' + id + ':' + serverName }
}

async function pair(allowHistory) {
  const alice = host('a.test', 'alice'),
    sam = host('b.test', 'sam')
  for (const h of [alice, sam]) {
    const other = h === alice ? sam : alice
    const storage = createMemoryStorage()
    h.storage = storage
    h.queue = outbox(storage, h.serverName, other.serverName, async () => {})
    h.start = (rooms = true) =>
      createMatrixServer({
        serverName: h.serverName,
        storage,
        identity: { authenticate: (id) => ({ id }), isActive: (id) => id === h.id },
        federation: { signer: h.signer, peers: [other.pin], rooms, allowHistory },
      })
    h.chat = h.start()
    h.api = h.chat.federation.rooms
    const { access_token } = await h.chat.exchange(h.id)
    h.request = async (path, method = 'GET', body, status = 200) => {
      const res = await h.chat.handle(
        new Request('https://' + h.serverName + route + path, {
          method,
          headers: { authorization: 'Bearer ' + access_token },
          body: JSON.stringify(body),
        }),
      )
      assert.equal(res.status, status, path)
      return res.json()
    }
    h.received = async (pdus, status = 200, txn = randomUUID()) => {
      const uri = '/_matrix/federation/v1/send/' + txn
      const body = { origin: other.serverName, origin_server_ts: Date.now(), edus: [], pdus }
      const header = authorization(
        { origin: other.serverName, destination: h.serverName, method: 'PUT', uri, content: body },
        other.signer,
      )
      const res = await h.chat.handle(
        new Request('https://' + h.serverName + uri, {
          method: 'PUT',
          headers: { authorization: header },
          body: JSON.stringify(body),
        }),
      )
      assert.equal(res.status, status, uri)
      return res.json()
    }
    h.pending = async () =>
      JSON.parse((await storage.read(h.serverName + '/rooms')).data).rooms[0].graph.pending.map(
        (tx) => tx.pdu,
      )
  }
  const invite = await alice.api.create(alice.user, [sam.user])
  const state = await sam.api.join(invite, sam.user)
  const room = state[0].room_id
  for (const h of [alice, sam]) {
    assert.equal(await h.api.install(state), room)
    h.path = 'rooms/' + encodeURIComponent(room) + '/'
    h.send = async (body, type = 'm.room.message', status = 200, txn = randomUUID()) =>
      (await h.request(h.path + 'send/' + type + '/' + txn, 'PUT', body, status)).event_id
    h.timeline = async () => (await h.request('sync')).rooms.join[room].timeline.events
    h.view = async () => projectTimeline(room, await h.timeline())
  }
  return { alice, sam, state, invite, room }
}

test('pending counts one delivery across the handoff from the room to the outbox', async () => {
  const { alice, sam } = await pair()
  const count = alice.chat.federation.pending
  assert.equal(await count(), 0)
  const id = await alice.send(text('Coffee?'))
  assert.equal(await count(), 1)
  const [pdu] = await alice.pending()
  await alice.queue.enqueueRoom(id, pdu)
  assert.equal(await count(), 1)
  assert.equal(await sam.chat.federation.pending(), 0)
  await alice.queue.enqueue('device', { type: 'test' })
  assert.equal(await count(), 2)
})

test('a cold delivery scan reads the room index without loading event bodies', async () => {
  const { alice, sam } = await pair()
  const { serverName, storage, signer } = alice
  const id = await alice.send(text('Coffee?'))
  const [pdu] = await alice.pending()
  await createEventStorage(storage, serverName).migrate()
  const reads = []
  const cold = createEventStorage(
    {
      ...storage,
      read(key) {
        reads.push(key)
        return storage.read(key)
      },
    },
    serverName,
  )
  const chat = createMatrixServer({
    serverName,
    storage: cold,
    identity: { authenticate: (id) => ({ id }), isActive: () => true },
    federation: { signer, peers: [sam.pin], rooms: true },
  })
  assert.equal(await chat.federation.pending(), 1)
  await alice.queue.enqueueRoom(id, pdu)
  assert.equal(await chat.federation.pending(), 1)
  assert.equal(reads.filter((key) => key.includes('/room-index/')).length, 1)
  assert.ok(!reads.some((key) => key.includes('/event/')))
})

test('after a split, room installation order cannot reorder the same destination queue', async () => {
  const { alice, sam } = await pair()
  const state = await sam.api.join(await alice.api.create(alice.user, [sam.user]), sam.user)
  const laterRoom = await alice.api.install(state)
  const send = 'rooms/' + encodeURIComponent(laterRoom) + '/send/m.room.message/'
  await alice.request(send + 'a', 'PUT', text('First, in room two'))
  await alice.send(text('Second, in room one'))
  await alice.request(send + 'b', 'PUT', text('Third, in room two'))
  const sent = []
  const queue = outbox(alice.storage, alice.serverName, sam.serverName, async (_, body) => {
    sent.push(body.pdus[0].content.body)
  })
  const rooms = sharedRooms(
    alice.serverName,
    alice.storage,
    alice.signer,
    () => sam.pin,
    async () => true,
    async () => {},
  )
  await rooms.transfer(sam.serverName, queue)
  assert.equal(await alice.chat.federation.pending(), 3)
  await queue.flush()
  assert.deepEqual(sent, ['First, in room two', 'Second, in room one', 'Third, in room two'])
  assert.equal(await alice.chat.federation.pending(), 0)
})

function change(pdu, host, patch) {
  const { signatures, hashes, ...input } = pdu
  return signPdu({ ...input, ...patch }, host.serverName, host.signer)
}

test('only the host can approve a complete, immutable invitation chain with active local members', async () => {
  const { alice, sam, state, invite, room } = await pair()
  assert.equal(await alice.api.install(state), room)
  await assert.rejects(sam.api.install(invite))
  await assert.rejects(sam.api.join(invite, alice.user))
  await assert.rejects(alice.api.create(alice.user, ['@visitor:third.test']))
  const fake = structuredClone(state)
  fake[2].content.invite = 0
  await assert.rejects(sam.api.install(fake))
  const localOnly = change(state[0], alice, {
    content: { room_version: '11', 'm.federate': false },
  })
  await assert.rejects(sam.api.install([localOnly, ...state.slice(1)]))
  const changed = change(state[2], alice, { content: { ...state[2].content, ban: '50' } })
  await assert.rejects(sam.api.install([state[0], state[1], changed, ...state.slice(3)]))
  await sam.request(sam.path + 'leave', 'POST', {}, 403)
  await alice.request(alice.path + 'invite', 'POST', { user_id: '@visitor:third.test' }, 403)
  await sam.chat.revokeUser('sam', { retire: true })
  await assert.rejects(sam.api.install(state))
})

test('signed but unauthorized history, wrong auth, missing predecessors and changed retries cannot enter sync', async () => {
  const { alice, sam, room, state } = await pair()
  const q = await alice.send(text('Original'))
  const [first] = await alice.pending()
  assert.equal(q, eventId(first))
  const wrongAuthor = change(first, alice, { sender: '@uninvited:a.test' })
  const wrongAuth = change(first, alice, { auth_events: [] })
  const wrongBase = change(first, alice, {
    depth: state.length,
    prev_events: [eventId(state.at(-2))],
  })
  const wrongRoom = change(first, alice, { room_id: '!other:a.test' })
  const stateChange = change(first, alice, {
    state_key: sam.user,
    type: 'm.room.member',
    content: { membership: 'leave' },
  })
  const forged = structuredClone(first)
  forged.content.body = 'Different'
  for (const invalid of [wrongAuthor, wrongAuth, wrongBase, wrongRoom, stateChange, forged])
    await sam.received([invalid], 403)
  const second = await alice.send(text('Next'))
  const later = (await alice.pending())[1]
  await sam.received([later], 403)
  await sam.received([first, wrongAuth], 403)
  assert.deepEqual(await sam.view(), [])
  const tx = randomUUID()
  const receipt = await sam.received([first], 200, tx)
  assert.deepEqual(receipt, { pdus: { [q]: {} } })
  assert.deepEqual(await sam.received([first], 200, tx), receipt)
  await sam.received([later], 403, tx)
  await sam.received([first, later])
  await sam.received([later])
  assert.deepEqual(
    (await sam.view()).map((x) => x.id),
    [q, second],
  )
  assert.equal((await sam.request('joined_rooms')).joined_rooms[0], room)
  sam.chat = sam.start(false)
  await sam.send(text('Disabled'), undefined, 403)
  await sam.received([first], 400)
})

test('concurrent local and remote commits survive a retry and do not trust a remote clock', async () => {
  const { alice, sam } = await pair()
  await alice.send(text('First'))
  const [first] = await alice.pending()
  const future = change(first, alice, { origin_server_ts: 8.64e15 })
  await sam.received([future])
  const id = await sam.send(text('My answer'))
  assert.ok(
    (await sam.timeline()).find((e) => e.event_id === id).origin_server_ts <= Date.now() + 10,
  )
  const txn = randomUUID()
  const [one, two] = await Promise.all([
    sam.send(text('Retry'), undefined, 200, txn),
    sam.send(text('Retry'), undefined, 200, txn),
    sam.received([first]),
  ])
  assert.equal(one, two)
  assert.equal((await sam.view()).length, 4)
  assert.equal((await sam.pending()).length, 2)
})

test('a concurrent redaction allows an offline text edit and its successor without restoring the target', async () => {
  const { alice, sam } = await pair()
  const target = await sam.send(text('Original'))
  await alice.received(await sam.pending())
  await alice.send({ redacts: target }, 'm.room.redaction')
  await sam.send({
    ...text('* Edited'),
    'm.new_content': text('Edited'),
    'm.relates_to': { rel_type: 'm.replace', event_id: target },
  })
  const next = await sam.send({ ...text('Next topic'), [CONTEXT]: [] })
  await alice.received((await sam.pending()).slice(-2))
  await sam.received(await alice.pending())
  const rows = await alice.view()
  assert.deepEqual(rows, await sam.view())
  assert.deepEqual(
    rows.map((row) => row.id),
    [next],
  )
})

for (const erase of ['question', 'edit', 'reply']) {
  test(
    'a concurrent redaction of the ' +
      erase +
      ' cannot promote a confirmation or block later delivery',
    async () => {
      const { alice, sam } = await pair()
      const question = await alice.send(text('Coffee?'))
      await sam.received(await alice.pending())
      const reply = await sam.send({
        ...text('Yes'),
        'm.relates_to': { rel_type: 'm.thread', event_id: question },
        [CONTEXT]: contextFor(await sam.view(), question),
      })
      await alice.received(await sam.pending())
      const edit = await alice.send({
        ...text('* New question'),
        'm.new_content': text('New question'),
        'm.relates_to': { rel_type: 'm.replace', event_id: question },
      })
      await sam.received((await alice.pending()).slice(-1))
      const review = reconfirmationFor(await sam.view(), [reply])
      await sam.send(review, RECONFIRM)
      const before = (await sam.pending()).at(-1)
      const invalid = change(before, sam, {
        content: { replies: [{ ...review.replies[0], event_id: question }] },
      })
      await alice.received([invalid], 403)
      await alice.send({ redacts: { question, edit, reply }[erase] }, 'm.room.redaction')
      await sam.received((await alice.pending()).slice(-1))
      await alice.received([invalid], 403)
      await alice.received([before])
      const next = await sam.send({ ...text('New topic'), [CONTEXT]: [] })
      await alice.received((await sam.pending()).slice(-1))
      const rows = await alice.view()
      assert.deepEqual(rows, await sam.view())
      assert.equal(rows.find((r) => r.id === next).text, 'New topic')
      assert.notEqual(rows.find((r) => r.id === reply)?.metadata.review, 'reconfirmed')
    },
  )
}

test('reordered and repeated federation transactions converge without confirming an unseen edit', async () => {
  const { alice, sam } = await pair()
  const question = await alice.send({ ...text('Coffee?'), [CONTEXT]: [] })
  await sam.received(await alice.pending())
  const reply = await sam.send({
    ...text('Yes'),
    'm.relates_to': { rel_type: 'm.thread', event_id: question },
    [CONTEXT]: contextFor(await sam.view(), question),
  })
  await alice.received(await sam.pending())
  const edit = (body) =>
    alice.send({
      ...text('* ' + body),
      'm.new_content': text(body),
      'm.relates_to': { rel_type: 'm.replace', event_id: question },
    })
  await edit('Coffee after standup?')
  await sam.received((await alice.pending()).slice(-1))

  // Pause both delivery workers. Sam's confirmation now depends on an
  // additional message Alice has never seen. Alice edits independently.
  await sam.send({ ...text('Different topic'), [CONTEXT]: [] })
  const snapshot = reconfirmationFor(await sam.view(), [reply])
  const confirmation = await sam.send(snapshot, RECONFIRM)
  const latest = await edit('Will you cover my shift?')
  const [parent, proof] = (await sam.pending()).slice(-2)
  const update = (await alice.pending()).slice(-1)
  const tx = randomUUID()
  await alice.received([proof], 403, tx)
  assert.ok(!(await alice.timeline()).some((e) => e.event_id === confirmation))
  await sam.received(update)
  await sam.received(update)
  await alice.received([parent])
  const receipt = await alice.received([proof], 200, tx)
  assert.deepEqual(await alice.received([proof], 200, tx), receipt)
  await alice.received([proof])
  await sam.send(snapshot, RECONFIRM, 409)

  async function compare() {
    const left = await alice.timeline()
    const right = await sam.timeline()
    const byId = (events) => new Map(events.map((e) => [e.event_id, e]))
    assert.equal(byId(left).size, left.length)
    assert.equal(byId(right).size, right.length)
    assert.deepEqual(byId(left), byId(right))
    const members = (events) => events.filter((e) => e.type === 'm.room.member')
    assert.deepEqual(members(left), members(right))
    assert.deepEqual(await alice.view(), await sam.view())
    return (await alice.view()).find((row) => row.id === reply)
  }
  const stale = await compare()
  assert.equal(stale.metadata.review, 'needs_review')
  assert.equal(stale.metadata.reviewedContext[0].revision_id, latest)
  const fresh = await sam.send(reconfirmationFor(await sam.view(), [reply]), RECONFIRM)
  await alice.received((await sam.pending()).slice(-1))
  assert.equal((await compare()).metadata.reconfirmationId, fresh)
})

// Use the real signed HTTP handlers in memory so a test can reorder, truncate
// or corrupt a peer's response independently of the HTTPS transport.
function historyPeer(alice, sam, transform = (x) => x) {
  const signed = async (uri, status = 200) => {
    const auth = authorization(
      { origin: sam.serverName, destination: alice.serverName, method: 'GET', uri },
      sam.signer,
    )
    const response = await alice.chat.handle(
      new Request('https://' + alice.serverName + uri, { headers: { authorization: auth } }),
    )
    assert.equal(response.status, status, uri)
    return transform(await response.json())
  }
  const remote = { ...alice.pin, signed }
  const receiver = sharedRooms(
    sam.serverName,
    sam.storage,
    sam.signer,
    (name) => {
      assert.equal(name, alice.serverName)
      return remote
    },
    async () => true,
    async () => {},
  )
  return { signed, receiver, repair: (room) => receiver.api.repair(room, alice.serverName) }
}

test('history requires a signed request from a joined peer, a specific room and bounded parameters', async () => {
  const { alice, sam, room } = await pair()
  const id = await alice.send(text('Only in this room'))
  const route = '/_matrix/federation/v1/backfill/' + encodeURIComponent(room)
  const params = '?v=' + encodeURIComponent(id) + '&limit=1'
  const { signed } = historyPeer(alice, sam)
  const res = await alice.chat.handle(new Request('https://a.test' + route + params))
  assert.equal(res.status, 401)
  assert.deepEqual((await signed(route + params)).pdus.map(eventId), [id])
  await signed(route + params + '&limit=2', 400)
  await signed(route + '?limit=1&v=__proto__', 400)
  await signed(route + '?limit=0&v=' + encodeURIComponent(id), 400)
  await signed('/_matrix/federation/v1/backfill/%21elsewhere%3Aa.test' + params, 403)
  const local = await alice.request('createRoom', 'POST', {
    creation_content: { 'm.federate': false },
  })
  await signed('/_matrix/federation/v1/backfill/' + encodeURIComponent(local.room_id) + params, 403)
  const hash = await alice.api.join(await sam.api.create(sam.user, [alice.user]), alice.user)
  const other = await alice.api.install(hash)
  await signed('/_matrix/federation/v1/backfill/' + encodeURIComponent(other) + params, 404)
})

test('recovery follows only signed predecessors across multiple reordered pages and parallel heads', async () => {
  const { alice, sam, room } = await pair()
  const first = await alice.send(text('First'))
  const next = await alice.send(text('Second'))
  const [a, b] = await alice.pending()
  const fork = change(a, alice, { content: text('Different branch'), origin_server_ts: 1 })
  const { repair } = historyPeer(alice, sam, (reply) => {
    if (!reply.pdus) return { ...reply, 'org.mieweb.forward_extremities': [eventId(fork), next] }
    const firstPage = reply.pdus.some((p) => eventId(p) === next)
    return { ...reply, pdus: firstPage ? [b, fork] : [...reply.pdus].reverse() }
  })
  assert.equal(await repair(room), 3)
  assert.deepEqual(
    new Set((await sam.view()).map((row) => row.id)),
    new Set([first, next, eventId(fork)]),
  )
  assert.equal(await repair(room), 0)
  assert.equal(await sam.chat.federation.pending(), 0)
})

test('unverifiable, unrelated and incomplete recovery pages never partially commit', async () => {
  const { alice, sam, room } = await pair()
  await alice.send(text('First'))
  await alice.send(text('Next'))
  const [a, b] = await alice.pending()
  const unrelated = change(a, alice, { content: text('Unrelated') })
  const corrupted = structuredClone(a)
  corrupted.content.body = 'Replaced by intermediary'
  const wrongRoom = change(a, alice, { room_id: '!other:a.test' })
  for (const pdus of [[b, corrupted], [b, wrongRoom], [b], [], [b, { ...a, content: {} }]]) {
    const { repair } = historyPeer(alice, sam, (reply) => (reply.pdus ? { ...reply, pdus } : reply))
    await assert.rejects(repair(room))
    assert.deepEqual(await sam.view(), [])
  }
  const { repair } = historyPeer(alice, sam, (reply) =>
    reply.pdus ? { ...reply, pdus: [unrelated, a, b] } : reply,
  )
  assert.equal(await repair(room), 2)
  assert.deepEqual(
    (await sam.view()).map((r) => r.text),
    ['First', 'Next'],
  )
})

test('backfill never exports erased text and requires the signed redaction before importing its empty predecessor', async () => {
  const { alice, sam, room } = await pair()
  const id = await alice.send(text('Deleted forever'))
  await alice.send({ redacts: id }, 'm.room.redaction')
  const { repair } = historyPeer(alice, sam, (reply) => {
    assert.ok(!JSON.stringify(reply).includes('Deleted forever'))
    return reply
  })
  assert.equal(await repair(room), 2)
  assert.equal(
    (await sam.timeline()).find((e) => e.event_id === id).unsigned.redacted_because.type,
    'm.room.redaction',
  )
  assert.deepEqual(await sam.view(), [])
})

test('an asynchronous history policy must explicitly approve the signed reader', async () => {
  const { alice, sam, room } = await pair(async () => false)
  const id = await alice.send(text('Blocked'))
  const uri =
    '/_matrix/federation/v1/backfill/' +
    encodeURIComponent(room) +
    '?limit=1&v=' +
    encodeURIComponent(id)
  await historyPeer(alice, sam).signed(uri, 403)
})

test('a missing erased parent retrieves its proof from behind the blocked transaction', async () => {
  const { alice, sam } = await pair()
  const erased = await alice.send(text('Deleted'))
  const next = await alice.send(text('Keep this'))
  await alice.send({ redacts: erased }, 'm.room.redaction')
  const [, child, redaction] = await alice.pending()
  const { receiver } = historyPeer(alice, sam, (reply) => {
    assert.ok(!JSON.stringify(reply).includes('Deleted'))
    const stripped = reply.pdus?.find((e) => eventId(e) === erased)
    if (stripped) stripped.untrustedExtension = 'Must not survive'
    return reply
  })
  const receive = (pdu) =>
    receiver.receive(alice.serverName, randomUUID(), {
      origin: alice.serverName,
      origin_server_ts: Date.now(),
      pdus: [pdu],
    })
  assert.deepEqual(await receive(child), { pdus: { [next]: {} } })
  assert.deepEqual(
    (await sam.view()).map((row) => row.text),
    ['Keep this'],
  )
  assert.ok(!(await sam.storage.read(sam.serverName + '/rooms')).data.includes('Must not survive'))
  await receive(redaction)
  assert.equal((await sam.timeline()).filter((e) => e.type === 'm.room.redaction').length, 1)
})
