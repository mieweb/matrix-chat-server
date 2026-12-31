import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { membershipHosts } from './membership-hosts.mjs'
import { delivery } from '../examples/public-lab/native/delivery.mjs'
import { eventId, signPdu } from '../dist/federation/pdu.js'
import { roomTransactionId } from '../dist/federation/outbox.js'

const path = (id) => 'rooms/' + encodeURIComponent(id) + '/'
const history = (id) =>
  '/_matrix/federation/v1/timestamp_to_event/' + encodeURIComponent(id) + '?dir=f&ts=0'
const message = (host, id, body, status) =>
  host.request(
    path(id) + 'send/m.room.message/' + randomUUID(),
    'PUT',
    {
      msgtype: 'm.text',
      body,
    },
    status,
  )
async function shared(owner, guest) {
  const id = await owner.api.create(owner.user)
  await owner.api.invite(id, owner.user, guest.user)
  await guest.api.join(id, guest.user)
  return id
}

test('a lost join behind a failed send retires only revoked deliveries and keeps the other room ordered', async (t) => {
  const [alice, sam] = await membershipHosts(t)
  const ops = await shared(alice, sam)
  const id = await alice.api.create(alice.user)
  await alice.api.invite(id, alice.user, sam.user)
  alice.drop = '/v2/send_join/'
  await assert.rejects(sam.api.join(id, sam.user), { status: 502 })
  const first = await message(alice, id, 'Before the missing receipt')
  await assert.rejects(alice.flush(sam), { status: 502 })
  assert.equal(await alice.chat.federation.pending(), 1)
  await message(alice, ops, 'First')
  const next = await message(alice, id, 'Staged in the room')
  await message(alice, ops, 'Second')
  await alice.api.kick(id, alice.user, sam.user)
  const kick = (await alice.room(id)).graph.heads[0]
  alice.start()
  sam.start()
  // Losing the receipt for an authorized delivery must still stop the FIFO.
  sam.drop = '/v1/send/'
  await assert.rejects(alice.flush(sam), { status: 502 })
  assert.equal(await alice.chat.federation.pending(), 4)
  assert.deepEqual(await sam.api.invites(sam.user), [{ room_id: id, sender: alice.user }])
  alice.start()
  assert.equal(await alice.flush(sam), 3)
  const queue = JSON.parse((await alice.storage.read(alice.serverName + '/federation/outbox')).data)
  for (const { event_id } of [first, next]) {
    const tx = roomTransactionId(sam.serverName, event_id)
    assert.equal(queue.cancelledBy[tx], kick)
    assert.ok(queue.seen.includes(tx))
    assert.equal(
      sam.paths.filter((p) => p.endsWith('/send/' + tx)).length,
      event_id === first.event_id ? 1 : 0,
    )
  }
  assert.equal(await alice.chat.federation.pending(), 0)
  assert.equal(await sam.room(id), undefined)
  assert.deepEqual(await sam.api.invites(sam.user), [])
  await sam.signed(alice, history(id), undefined, 403)
  assert.deepEqual(
    (await sam.room(ops)).events
      .filter((e) => e.type === 'm.room.message')
      .map((e) => e.content.body),
    ['First', 'Second'],
  )
  await alice.api.invite(id, alice.user, sam.user)
  await sam.api.join(id, sam.user)
  await message(sam, id, 'New grant')
  assert.equal(await sam.flush(alice), 1)
})

test('one lab worker schedule drains a cancelled batch before a removal and another room', async (t) => {
  const [alice, sam] = await membershipHosts(t)
  const id = await shared(alice, sam)
  const ops = await shared(alice, sam)
  for (let i = 0; i < 51; i++) await message(alice, id, 'Cancelled ' + i)
  await alice.api.kick(id, alice.user, sam.user)
  const kick = (await alice.room(id)).graph.heads[0]
  const handoff = await message(alice, ops, 'Handoff')
  assert.equal(await alice.chat.federation.pending(), 53)
  const cursor = (await sam.request('sync')).next_batch
  const worker = delivery(alice.storage, () => alice.chat, [sam.serverName])
  t.after(worker.close)
  worker.schedule('workspace', Date.now() + 60000)
  await t.waitFor(async () => assert.equal(await alice.chat.federation.pending(), 0), {
    interval: 50,
    timeout: 3000,
  })
  const { rooms } = await sam.request('sync?since=' + cursor)
  assert.deepEqual(
    rooms.leave[id].timeline.events.map((e) => e.event_id),
    [kick],
  )
  assert.deepEqual(
    rooms.join[ops].timeline.events.map((e) => e.event_id),
    [handoff.event_id],
  )
  assert.ok(!(await sam.room(id)).events.some((e) => e.type === 'm.room.message'))
})

for (const redact of [false, true]) {
  test(
    'an offline removal with a ' +
      (redact ? 'redacted' : 'missing') +
      ' predecessor only revokes the original join',
    async (t) => {
      const [alice, sam, jordan] = await membershipHosts(t)
      const id = await shared(alice, sam)
      await alice.api.invite(id, alice.user, jordan.user)
      await jordan.api.join(id, jordan.user)
      await alice.flush(sam)
      const prior = await sam.room(id)
      const cursor = (await sam.request('sync')).next_batch
      const missed = await message(jordan, id, 'Missed while offline')
      if (redact)
        await jordan.request(
          path(id) + 'redact/' + encodeURIComponent(missed.event_id) + '/erase',
          'PUT',
          {},
        )
      await jordan.flush(alice)
      await alice.api.kick(id, alice.user, sam.user)
      const room = await alice.room(id)
      const kick = room.graph.pdus[room.graph.heads[0]]
      const send = (sender, pdu, status) =>
        sender.signed(
          sam,
          '/_matrix/federation/v1/send/' + randomUUID(),
          {
            origin: sender.serverName,
            origin_server_ts: Date.now(),
            pdus: [pdu],
            edus: [],
          },
          status,
        )
      const { hashes, signatures, ...raw } = kick
      await send(
        alice,
        signPdu(
          { ...raw, auth_events: kick.auth_events.slice(0, -1) },
          alice.serverName,
          alice.signer,
        ),
        403,
      )
      assert.ok((await sam.request('sync')).rooms.join[id])
      await alice.flush(jordan)
      const before = alice.paths.length
      sam.drop = '/v1/send/'
      await assert.rejects(alice.flush(sam), { status: 502 })
      sam.start()
      alice.start()
      assert.equal(await alice.flush(sam), 1)
      assert.ok(!alice.paths.slice(before).some((p) => p.includes('/backfill/')))
      const left = await sam.request('sync?since=' + cursor)
      assert.deepEqual(
        left.rooms.leave[id].timeline.events.map((e) => e.event_id),
        [eventId(kick)],
      )
      assert.equal(left.rooms.join[id], undefined)
      assert.deepEqual(left.account_data.events, [])
      await send(alice, kick, 200)
      assert.equal((await sam.request('sync?since=' + left.next_batch)).rooms.leave[id], undefined)
      assert.deepEqual((await sam.request('joined_rooms')).joined_rooms, [])
      await sam.request(path(id) + 'messages?dir=f', 'GET', undefined, 403)
      await message(sam, id, 'No longer a member', 403)
      await assert.rejects(sam.api.join(id, sam.user), { status: 403 })
      await sam.signed(alice, history(id), undefined, 403)
      await sam.signed(jordan, history(id), undefined, 403)
      await assert.rejects(sam.chat.federation.rooms.repair(id, alice.serverName), { status: 403 })
      assert.equal(await jordan.flush(sam), 0)
      const denied = await sam.room(id)
      assert.deepEqual(denied.events, prior.events)
      assert.deepEqual(denied.graph.heads, prior.graph.heads)
      assert.equal(denied.graph.links[eventId(kick)], undefined)
      assert.ok(!JSON.stringify(denied).includes('Missed while offline'))
      await alice.api.invite(id, alice.user, sam.user)
      await sam.api.join(id, sam.user)
      const restored = await sam.room(id)
      assert.ok(restored.graph.links[eventId(kick)])
      assert.equal(restored.graph.withdrawals, undefined)
      if (redact) assert.ok(!JSON.stringify(restored).includes('Missed while offline'))
      await send(alice, kick, 200)
      await message(sam, id, 'Rejoined')
      assert.ok((await sam.request('sync')).rooms.join[id])
    },
  )
}

async function otherClient(sam) {
  const { access_token } = await sam.chat.exchange('other')
  return async (endpoint) => {
    const response = await sam.app.inject({
      url: '/_matrix/client/v3/' + endpoint,
      headers: { authorization: 'Bearer ' + access_token },
    })
    assert.equal(response.statusCode, 200)
    return response.json()
  }
}

test('two offline residents lose only their own grants and a lost rejoin can be withdrawn again', async (t) => {
  const [alice, sam, jordan] = await membershipHosts(t)
  const other = '@other:' + sam.serverName
  const id = await shared(alice, sam)
  await alice.api.invite(id, alice.user, other)
  await sam.api.join(id, other)
  await alice.api.invite(id, alice.user, jordan.user)
  await jordan.api.join(id, jordan.user)
  await alice.flush(sam)
  await message(jordan, id, 'Before both departures')
  await jordan.flush(alice)
  await alice.api.kick(id, alice.user, sam.user)
  await alice.api.kick(id, alice.user, other)
  sam.drop = '/v1/send/'
  await assert.rejects(alice.flush(sam), { status: 502 })
  sam.start()
  assert.deepEqual((await sam.request('joined_rooms')).joined_rooms, [])
  const otherRequest = await otherClient(sam)
  const rooms = () => otherRequest('joined_rooms')
  assert.deepEqual((await rooms()).joined_rooms, [id])
  assert.equal(await alice.flush(sam), 2)
  assert.deepEqual((await rooms()).joined_rooms, [])
  await alice.api.invite(id, alice.user, sam.user)
  alice.drop = '/v2/send_join/'
  await assert.rejects(sam.api.join(id, sam.user), { status: 502 })
  await alice.api.kick(id, alice.user, sam.user)
  await alice.flush(sam)
  assert.deepEqual(await sam.api.invites(sam.user), [])
  await alice.api.invite(id, alice.user, other)
  await sam.api.join(id, other)
  assert.deepEqual((await rooms()).joined_rooms, [id])
  assert.deepEqual((await sam.request('joined_rooms')).joined_rooms, [])
})

test('a surviving local member can still recover the signed history after another account is removed', async (t) => {
  const [alice, sam, jordan] = await membershipHosts(t)
  const other = '@other:' + sam.serverName
  const id = await shared(alice, sam)
  await alice.api.invite(id, alice.user, other)
  await sam.api.join(id, other)
  await alice.api.invite(id, alice.user, jordan.user)
  await jordan.api.join(id, jordan.user)
  await alice.flush(sam)
  const otherRequest = await otherClient(sam)
  const before = (await otherRequest('sync')).next_batch
  const missed = await message(jordan, id, 'Still shared with the other member')
  await jordan.flush(alice)
  await alice.api.kick(id, alice.user, sam.user)
  await alice.flush(sam)
  for (const after of [false, true]) {
    const update = await otherRequest('sync?since=' + before + '&use_state_after=' + after)
    const view = update.rooms.join[id]
    const state = after ? view.state_after : view.state
    assert.equal(state.events.find((e) => e.state_key === sam.user).content.membership, 'leave')
    assert.deepEqual(view.timeline.events, [])
  }
  const cursor = (await sam.request('sync')).next_batch
  await sam.chat.federation.rooms.repair(id, alice.serverName)
  assert.equal((await sam.request('sync?since=' + cursor)).rooms.leave[id], undefined)
  assert.ok((await sam.room(id)).graph.links[missed.event_id])
  assert.deepEqual((await sam.request('joined_rooms')).joined_rooms, [])
  await sam.signed(alice, history(id))
})

test('disabling dynamic membership on restart keeps revoked payloads queued until checked', async (t) => {
  const [alice, sam] = await membershipHosts(t)
  const id = await shared(alice, sam)
  await message(alice, id, 'Never transmitted')
  await alice.api.kick(id, alice.user, sam.user)
  alice.start(false)
  await assert.rejects(alice.flush(sam), { status: 403 })
  assert.equal(await alice.chat.federation.pending(), 2)
  alice.start()
  assert.equal(await alice.flush(sam), 1)
  assert.deepEqual((await sam.request('joined_rooms')).joined_rooms, [])
  assert.ok(!JSON.stringify(await sam.room(id)).includes('Never transmitted'))
})

test('neither a pending nor a missed edit can send a review notice under a revoked grant', async (t) => {
  const [alice, sam] = await membershipHosts(t)
  const deliveries = []
  sam.push = { subscribed: () => true, deliver: (n) => deliveries.push(n) }
  sam.start()
  const id = await shared(alice, sam)
  const { event_id } = await message(alice, id, 'Coffee?')
  await alice.flush(sam)
  await message(sam, id, 'Yes')
  await sam.flush(alice)
  const edit = (body) =>
    alice.request(path(id) + 'send/m.room.message/' + randomUUID(), 'PUT', {
      msgtype: 'm.text',
      body: '* ' + body,
      'm.new_content': { msgtype: 'm.text', body },
      'm.relates_to': { rel_type: 'm.replace', event_id },
    })
  await edit('Tea?')
  await alice.flush(sam)
  assert.equal((await sam.request('sync')).account_data.events.length, 1)
  await edit('Missed edit')
  await alice.api.kick(id, alice.user, sam.user)
  assert.equal(await alice.flush(sam), 1)
  assert.deepEqual((await sam.request('sync')).account_data.events, [])
  await alice.api.invite(id, alice.user, sam.user)
  await sam.api.join(id, sam.user)
  assert.equal(await sam.chat.deliverPending(), 0)
  assert.deepEqual(deliveries, [])
  assert.deepEqual((await sam.request('sync')).account_data.events, [])
  await edit('After joining again')
  await alice.flush(sam)
  assert.equal(await sam.chat.deliverPending(), 1)
  assert.equal(deliveries.length, 1)
})
