import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { membershipHosts } from './membership-hosts.mjs'

const messages = (id) => 'rooms/' + encodeURIComponent(id) + '/messages?dir=f&limit=100'
const send = (host, id, body) =>
  host.request('rooms/' + encodeURIComponent(id) + '/send/m.room.message/' + randomUUID(), 'PUT', {
    msgtype: 'm.text',
    body,
  })

async function residentRoom(alice, sam, user = sam.user) {
  const id = await alice.api.create(alice.user)
  await alice.api.invite(id, alice.user, user)
  await sam.api.join(id, user)
  return id
}

async function interruptedJoin(alice, sam, id, user) {
  await alice.api.invite(id, alice.user, user)
  alice.drop = '/v2/send_join/'
  await assert.rejects(sam.api.join(id, user), { status: 502 })
}

// Deliver the real creator-signed kick before the missing predecessor.
async function kickFirst(alice, sam, id, user) {
  await alice.api.kick(id, alice.user, user)
  const { graph } = await alice.room(id)
  const kick = graph.pdus[graph.heads[0]]
  await alice.signed(sam, '/_matrix/federation/v1/send/' + randomUUID(), {
    origin: alice.serverName,
    origin_server_ts: Date.now(),
    pdus: [kick],
    edus: [],
  })
}

async function otherRequest(sam, path, status = 200) {
  const { access_token } = await sam.chat.exchange('other')
  const response = await sam.app.inject({
    url: '/_matrix/client/v3/' + path,
    headers: { authorization: 'Bearer ' + access_token },
  })
  assert.equal(response.statusCode, status)
  return response.json()
}

const otherReads = (sam, id, status) => otherRequest(sam, messages(id), status)

test('removing a pending join before the last resident keeps another room flowing', async (t) => {
  const [alice, sam] = await membershipHosts(t)
  const other = '@other:' + sam.serverName
  const id = await residentRoom(alice, sam)
  const ops = await residentRoom(alice, sam)
  await interruptedJoin(alice, sam, id, other)
  await alice.api.kick(id, alice.user, other)
  await alice.api.kick(id, alice.user, sam.user)
  await send(alice, ops, 'Handoff')
  sam.start()
  await alice.flush(sam)
  assert.equal(await alice.chat.federation.pending(), 0)
  assert.deepEqual(await sam.api.invites(other), [])
  await sam.request(messages(id), 'GET', undefined, 403)
  await otherReads(sam, id, 403)
  const { chunk } = await sam.request(messages(ops))
  assert.deepEqual(
    chunk.filter((e) => e.type === 'm.room.message').map((e) => e.content.body),
    ['Handoff'],
  )
})

for (const delivered of [false, true]) {
  const state = delivered ? 'delivered' : 'queued'
  test(`declining a ${state} invite does not block removal of the last resident`, async (t) => {
    const [alice, sam] = await membershipHosts(t)
    const other = '@other:' + sam.serverName
    const id = await residentRoom(alice, sam)
    const ops = await residentRoom(alice, sam)
    await alice.api.invite(id, alice.user, other)
    if (delivered) assert.equal(await alice.flush(sam), 1)
    await sam.api.leave(id, other)
    await alice.api.kick(id, alice.user, sam.user)
    const handoff = await send(alice, ops, 'Handoff')
    await alice.flush(sam)
    assert.equal(await alice.chat.federation.pending(), 0)
    await sam.request(messages(id), 'GET', undefined, 403)
    const { chunk } = await sam.request(messages(ops))
    assert.ok(chunk.some((event) => event.event_id === handoff.event_id))
    assert.equal((await otherRequest(sam, 'sync')).rooms.invite[id], undefined)
    await otherReads(sam, id, 403)
    await alice.api.invite(id, alice.user, other)
    await sam.api.join(id, other)
    await otherReads(sam, id, 200)
    await sam.request(messages(id), 'GET', undefined, 403)
  })
}

test('an already delivered invite stays withdrawn until a fresh invitation and rejoin', async (t) => {
  const [alice, sam] = await membershipHosts(t)
  const other = '@other:' + sam.serverName
  const id = await residentRoom(alice, sam, other)
  await alice.api.invite(id, alice.user, sam.user)
  assert.equal(await alice.flush(sam), 1)
  assert.ok((await sam.request('sync')).rooms.invite[id])
  alice.drop = '/v2/send_join/'
  await assert.rejects(sam.api.join(id, sam.user), { status: 502 })
  await alice.api.kick(id, alice.user, sam.user)
  await alice.api.kick(id, alice.user, other)
  await alice.flush(sam)
  sam.start()
  assert.equal((await sam.request('sync')).rooms.invite[id], undefined)
  await sam.request(messages(id), 'GET', undefined, 403)
  await otherReads(sam, id, 403)
  await alice.api.invite(id, alice.user, sam.user)
  await sam.api.join(id, sam.user)
  await sam.request(messages(id))
  await otherReads(sam, id, 403)
})

test('a kick with a missing parent clears a lost join already delivered to a co-resident', async (t) => {
  const [alice, sam] = await membershipHosts(t)
  const id = await residentRoom(alice, sam, '@other:' + sam.serverName)
  await interruptedJoin(alice, sam, id, sam.user)
  // The co-resident's queue installs the invite and join before Sam retries.
  assert.equal(await alice.flush(sam), 2)
  await sam.request(messages(id))
  const cursor = (await sam.request('sync')).next_batch
  await send(alice, id, 'Missed before removal')
  await kickFirst(alice, sam, id, sam.user)
  assert.deepEqual(await sam.api.invites(sam.user), [])
  assert.equal((await sam.request('sync')).rooms.invite[id], undefined)
  const { rooms } = await sam.request('sync?since=' + cursor)
  assert.deepEqual(
    rooms.leave[id].timeline.events.map((e) => e.content.membership),
    ['leave'],
  )
  await sam.request(messages(id), 'GET', undefined, 403)
  await otherReads(sam, id, 200)
  await alice.api.invite(id, alice.user, sam.user)
  await sam.api.join(id, sam.user)
  await sam.request(messages(id))
})

test('a kick of an interrupted rejoin does not use the previously withdrawn grant', async (t) => {
  const [alice, sam] = await membershipHosts(t)
  const other = '@other:' + sam.serverName
  const id = await residentRoom(alice, sam)
  await alice.api.invite(id, alice.user, other)
  await sam.api.join(id, other)
  await alice.flush(sam)
  await send(alice, id, 'Missed before removal')
  await kickFirst(alice, sam, id, sam.user)
  await sam.request(messages(id), 'GET', undefined, 403)
  await interruptedJoin(alice, sam, id, sam.user)
  await kickFirst(alice, sam, id, sam.user)
  assert.deepEqual(await sam.api.invites(sam.user), [])
  await sam.request(messages(id), 'GET', undefined, 403)
  const { chunk } = await otherReads(sam, id, 200)
  assert.ok(chunk.some((event) => event.content.body === 'Missed before removal'))
  await alice.flush(sam)
  assert.equal(await alice.chat.federation.pending(), 0)
  await sam.request(messages(id), 'GET', undefined, 403)
})

test('retrying an earlier join preserves the later withdrawal of a different resident', async (t) => {
  const [alice, sam] = await membershipHosts(t)
  const id = await residentRoom(alice, sam)
  const other = '@other:' + sam.serverName
  await interruptedJoin(alice, sam, id, other)
  await kickFirst(alice, sam, id, sam.user)
  await sam.request(messages(id), 'GET', undefined, 403)
  sam.start()
  await sam.api.join(id, other)
  await otherReads(sam, id, 200)
  await sam.request(messages(id), 'GET', undefined, 403)
  await alice.flush(sam)
  await otherReads(sam, id, 200)
  await sam.request(messages(id), 'GET', undefined, 403)
})
