import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { membershipHosts } from './membership-hosts.mjs'
import { eventId, signPdu } from '../dist/federation/pdu.js'

const history = (id) =>
  '/_matrix/federation/v1/timestamp_to_event/' + encodeURIComponent(id) + '?dir=f&ts=0'
async function interruptedJoin(t) {
  const [alice, sam, jordan] = await membershipHosts(t)
  const id = await alice.api.create(alice.user)
  await alice.api.invite(id, alice.user, sam.user)
  alice.drop = '/v2/send_join/'
  await assert.rejects(sam.api.join(id, sam.user), { status: 502 })
  const room = await alice.room(id)
  const join = room.graph.pdus[room.graph.heads[0]]
  assert.equal(join.content.membership, 'join')
  assert.equal(await sam.room(id), undefined)
  await alice.api.kick(id, alice.user, sam.user)
  const revoked = await alice.room(id)
  const kick = revoked.graph.pdus[revoked.graph.heads[0]]
  return { alice, sam, jordan, id, join, kick }
}

test('the signed removal of an unacknowledged join survives restart and permits only a fresh invitation', async (t) => {
  const { alice, sam, id, join } = await interruptedJoin(t)
  sam.start()
  alice.start()
  await assert.rejects(sam.api.join(id, sam.user), { status: 502 })
  await sam.signed(alice, history(id), undefined, 403)
  sam.drop = '/v1/send/'
  await assert.rejects(alice.flush(sam), { status: 502 })
  sam.start()
  assert.deepEqual(await sam.api.invites(sam.user), [])
  assert.equal(await alice.flush(sam), 1)
  assert.equal(await alice.chat.federation.pending(), 0)
  assert.equal(await sam.room(id), undefined)
  await assert.rejects(sam.api.join(id, sam.user), { status: 403 })
  await sam.signed(alice, history(id), undefined, 403)
  await alice.api.invite(id, alice.user, sam.user)
  const path =
    '/_matrix/federation/v2/send_join/' +
    encodeURIComponent(id) +
    '/' +
    encodeURIComponent(eventId(join))
  await sam.signed(alice, path, join, 403)
  await sam.signed(alice, history(id), undefined, 403)
  const waiting = (await sam.request('sync')).rooms
  assert.ok(waiting.invite[id])
  assert.equal(waiting.join[id], undefined)
  await sam.api.join(id, sam.user)
  await sam.signed(alice, history(id))
  assert.notEqual((await sam.room(id)).graph.heads[0], eventId(join))
})

test('only the original resident can withdraw its exact pending join', async (t) => {
  const { alice, sam, jordan, id, kick } = await interruptedJoin(t)
  const send = (from, pdu) =>
    from.signed(
      sam,
      '/_matrix/federation/v1/send/' + randomUUID(),
      {
        origin: from.serverName,
        origin_server_ts: Date.now(),
        pdus: [pdu],
        edus: [],
      },
      403,
    )
  const { signatures, hashes, ...body } = kick
  await send(jordan, kick)
  for (const changes of [
    { auth_events: [kick.auth_events[0]] },
    { state_key: '@other:sam.test' },
    { sender: '@other:alice.test' },
    { content: { membership: 'join' } },
  ])
    await send(alice, signPdu({ ...body, ...changes }, alice.serverName, alice.signer))
  assert.deepEqual(await sam.api.invites(sam.user), [{ room_id: id, sender: alice.user }])
  assert.equal(await sam.room(id), undefined)
  assert.equal(await alice.flush(sam), 1)
  assert.deepEqual(await sam.api.invites(sam.user), [])
})

test('a verified kick clears only the unanswered join on a server with another resident', async (t) => {
  const [alice, sam] = await membershipHosts(t)
  const other = '@other:' + sam.serverName
  const id = await alice.api.create(alice.user)
  await alice.api.invite(id, alice.user, other)
  await sam.api.join(id, other)
  await alice.api.invite(id, alice.user, sam.user)
  alice.drop = '/v2/send_join/'
  await assert.rejects(sam.api.join(id, sam.user), { status: 502 })
  await alice.api.kick(id, alice.user, sam.user)
  assert.equal(await alice.flush(sam), 3)
  sam.start()
  assert.deepEqual(await sam.api.invites(sam.user), [])
  const room = 'rooms/' + encodeURIComponent(id) + '/'
  await sam.request(room + 'messages?dir=f', 'GET', undefined, 403)
  await sam.signed(alice, history(id))
  await alice.api.invite(id, alice.user, sam.user)
  const waiting = (await sam.request('sync')).rooms
  assert.ok(waiting.invite[id])
  assert.equal(waiting.join[id], undefined)
  await sam.api.join(id, sam.user)
  await alice.flush(sam)
  assert.equal((await sam.request(room + 'members?membership=join')).chunk.length, 3)
})
