import assert from 'node:assert/strict'
import test from 'node:test'
import { membershipHosts } from './membership-hosts.mjs'
import { eventId, signPdu } from '../dist/federation/pdu.js'

const roomPath = (id) => 'rooms/' + encodeURIComponent(id) + '/'
const historyPath = (id) =>
  '/_matrix/federation/v1/timestamp_to_event/' + encodeURIComponent(id) + '?ts=0&dir=f'
const questions = (h, id) =>
  h
    .request(roomPath(id) + 'messages?dir=f&limit=100')
    .then((r) => r.chunk.filter((e) => e.type === 'm.room.message').map((e) => e.content.body))
const say = (h, id, txn, text, code) =>
  h.request(
    roomPath(id) + 'send/m.room.message/' + txn,
    'PUT',
    { msgtype: 'm.text', body: text },
    code,
  )
const denied = { status: 403 }

test('remote invites disclose no history, joins survive a lost reply, and a new host joins a live conversation', async (t) => {
  const [alice, sam, jordan, outsider] = await membershipHosts(t)
  const id = await alice.api.create(alice.user)
  const path = roomPath(id)
  await say(alice, id, 'one', 'Coffee?')
  await assert.rejects(alice.api.invite(id, alice.user, outsider.user), denied)
  await outsider.signed(alice, historyPath(id), undefined, 401)
  await sam.signed(alice, historyPath(id), undefined, 403)
  await sam.signed(
    alice,
    '/_matrix/federation/v1/make_join/' +
      encodeURIComponent(id) +
      '/' +
      encodeURIComponent(sam.user) +
      '?ver=11',
    undefined,
    403,
  )
  await alice.request(path + 'invite', 'POST', { user_id: sam.user })
  assert.deepEqual(await sam.api.invites(sam.user), [{ room_id: id, sender: alice.user }])
  const waiting = await sam.request('sync')
  assert.deepEqual(
    waiting.rooms.invite[id].invite_state.events.map((e) => e.type),
    ['m.room.create', 'm.room.member'],
  )
  assert.equal(JSON.stringify(waiting).includes('Coffee?'), false)
  await sam.signed(alice, historyPath(id), undefined, 403)
  await sam.request(path + 'messages?dir=f', 'GET', undefined, 404)
  sam.denied = true
  await sam.request('join/' + encodeURIComponent(id), 'POST', {}, 403)
  sam.denied = false
  alice.drop = 'send_join'
  await sam.request('join/' + encodeURIComponent(id), 'POST', {}, 502)
  sam.start()
  assert.deepEqual(await sam.request('join/' + encodeURIComponent(id), 'POST', {}), { room_id: id })
  const attempts = alice.paths.filter((p) => p.includes('send_join'))
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0], attempts[1])
  assert.deepEqual(await questions(sam, id), ['Coffee?'])
  assert.deepEqual(await sam.api.invites(sam.user), [])
  await say(sam, id, 'two', 'Absolutely!')
  await sam.flush(alice)
  await assert.rejects(sam.api.invite(id, sam.user, jordan.user), denied)
  await alice.api.invite(id, alice.user, jordan.user)
  await jordan.api.join(id, jordan.user)
  await alice.flush(sam)
  assert.deepEqual(await questions(jordan, id), ['Coffee?', 'Absolutely!'])
  await say(jordan, id, 'three', 'I am in too.')
  await jordan.flush(alice)
  await jordan.flush(sam)
  for (const h of [alice, sam, jordan]) {
    assert.deepEqual(await questions(h, id), ['Coffee?', 'Absolutely!', 'I am in too.'])
    assert.equal((await h.room(id)).graph.destinations.length, 2)
    assert.equal((await h.request(path + 'members?membership=join')).chunk.length, 3)
  }
})

test('decline, voluntary leave, re-invite and moderator kick revoke reads and future deliveries', async (t) => {
  const [alice, sam, jordan] = await membershipHosts(t)
  const id = await alice.api.create(alice.user)
  const path = roomPath(id)
  await alice.api.invite(id, alice.user, sam.user)
  await sam.api.leave(id, sam.user)
  assert.equal(await sam.room(id), undefined)
  assert.ok(alice.paths.some((p) => p.includes('send_leave')))
  await sam.signed(alice, historyPath(id), undefined, 403)
  await alice.api.invite(id, alice.user, sam.user)
  await sam.api.join(id, sam.user)
  await sam.request(path + 'leave', 'POST', {})
  await say(sam, id, 'one', 'Cannot leak', 403)
  await sam.flush(alice)
  await sam.signed(alice, historyPath(id), undefined, 403)
  await say(alice, id, 'two', 'Only with new invitation.')
  assert.equal(await alice.flush(sam), 0)
  await alice.api.invite(id, alice.user, sam.user)
  await sam.api.join(id, sam.user)
  assert.deepEqual(await questions(sam, id), ['Only with new invitation.'])
  await alice.api.invite(id, alice.user, jordan.user)
  await jordan.api.join(id, jordan.user)
  await alice.flush(sam)
  const before = (await sam.request('sync')).next_batch
  await jordan.request(path + 'kick', 'POST', { user_id: sam.user }, 403)
  await alice.request(path + 'kick', 'POST', { user_id: sam.user })
  await alice.flush(sam)
  await alice.flush(jordan)
  assert.ok((await sam.request('sync?since=' + before)).rooms.leave[id])
  await sam.request(path + 'messages?dir=f', 'GET', undefined, 403)
  await sam.signed(alice, historyPath(id), undefined, 403)
  await sam.signed(jordan, historyPath(id), undefined, 403)
  await say(jordan, id, 'three', 'Still joined.')
  assert.equal(await jordan.flush(sam), 0)
  await jordan.flush(alice)
  assert.deepEqual(await questions(alice, id), ['Only with new invitation.', 'Still joined.'])
})

test('fixed, private and disabled rooms cannot become dynamic through a peer or client route', async (t) => {
  const [alice, sam, jordan] = await membershipHosts(t)
  const local = (
    await alice.request('createRoom', 'POST', { creation_content: { 'm.federate': false } })
  ).room_id
  await assert.rejects(alice.api.invite(local, alice.user, sam.user), denied)
  await alice.request(roomPath(local) + 'invite', 'POST', { user_id: sam.user }, 403)
  await sam.signed(alice, historyPath(local), undefined, 403)
  const a = alice.chat.federation.rooms,
    b = sam.chat.federation.rooms
  const initial = await b.join(await a.create(alice.user, [sam.user]), sam.user)
  const fixed = await a.install(initial)
  await b.install(initial)
  await assert.rejects(alice.api.invite(fixed, alice.user, jordan.user), denied)
  await sam.request(roomPath(fixed) + 'leave', 'POST', {}, 403)
  const id = await alice.api.create(alice.user)
  sam.start(false)
  assert.equal(sam.api, undefined)
  await assert.rejects(alice.api.invite(id, alice.user, sam.user), { status: 502 })
  sam.start()
  sam.retired = true
  await assert.rejects(alice.api.invite(id, alice.user, sam.user), { status: 502 })
  sam.retired = false
  await alice.api.invite(id, alice.user, sam.user)
  const make =
    '/_matrix/federation/v1/make_join/' +
    encodeURIComponent(id) +
    '/' +
    encodeURIComponent(sam.user)
  await jordan.signed(alice, make + '?ver=11', undefined, 403)
  await sam.signed(alice, make + '?ver=12', undefined, 403)
  const { event } = await sam.signed(alice, make + '?ver=11')
  const forged = signPdu(
    { ...event, origin: sam.serverName, state_key: jordan.user },
    sam.serverName,
    sam.signer,
  )
  await sam.signed(
    alice,
    '/_matrix/federation/v2/send_join/' +
      encodeURIComponent(id) +
      '/' +
      encodeURIComponent(eventId(forged)),
    forged,
    403,
  )
  await sam.signed(alice, historyPath(id), undefined, 403)
})

test('declining a second invitation on a resident server preserves membership and history for its first account', async (t) => {
  const [alice, sam] = await membershipHosts(t)
  const id = await alice.api.create(alice.user)
  await alice.api.invite(id, alice.user, sam.user)
  await sam.api.join(id, sam.user)
  const other = '@other:' + sam.serverName
  await alice.api.invite(id, alice.user, other)
  await alice.flush(sam)
  await sam.api.leave(id, other)
  await alice.flush(sam)
  assert.equal((await sam.request(roomPath(id) + 'members?membership=invite')).chunk.length, 0)
  assert.deepEqual(await sam.api.invites(other), [])
  await say(alice, id, 'later', 'Still here?')
  await alice.flush(sam)
  assert.deepEqual(await questions(sam, id), ['Still here?'])
  await alice.api.invite(id, alice.user, other)
  await sam.api.join(id, other)
  await alice.flush(sam)
  assert.equal((await sam.request(roomPath(id) + 'members?membership=join')).chunk.length, 3)
  await alice.api.kick(id, alice.user, sam.user)
  await alice.flush(sam)
  await sam.request(roomPath(id) + 'messages?dir=f', 'GET', undefined, 403)
  await sam.signed(alice, historyPath(id))
  await sam.api.leave(id, other)
  await sam.flush(alice)
  await sam.signed(alice, historyPath(id), undefined, 403)
})
