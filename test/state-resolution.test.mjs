import test from 'node:test'
import assert from 'node:assert/strict'
import { vectors, resolve } from './interop/resolution.mjs'

import { randomUUID } from 'node:crypto'
import { eventId, signPdu } from '../dist/federation/pdu.js'
import { signNext } from '../dist/federation/room-graph.js'
import { membershipHosts } from './membership-hosts.mjs'
import {
  CONTEXT,
  RECONFIRM,
  contextFor,
  projectTimeline,
  reconfirmationFor,
} from '../dist/revisions.js'

test('independent membership branches resolve to the same state in either order', async () => {
  const cases = await vectors()
  for (const { name, branches, expected, jordan } of cases) {
    const { resolved, state } = resolve(branches)
    const sam = state.find((e) => e.state_key === '@sam:sam.test')
    assert.equal(sam.content.membership, expected, name)
    if (expected === 'leave') assert.equal(sam.sender, '@alex:alex.test', name)
    if (jordan)
      assert.equal(
        state.find((e) => e.state_key === '@jordan:jordan.test').content.membership,
        'join',
      )
    for (const order of [branches.slice().reverse(), [...branches.slice(1), branches[0]]])
      assert.deepEqual(resolve(order).resolved, resolved, name)
  }
})

const text = (body) => ({ msgtype: 'm.text', body })
const edit = (id, body) => ({
  ...text('* ' + body),
  'm.new_content': text(body),
  'm.relates_to': { rel_type: 'm.replace', event_id: id },
})
async function conversation(t) {
  const [alex, sam, jordan] = await membershipHosts(t)
  const id = await alex.api.create(alex.user)
  for (const other of [sam, jordan]) {
    await alex.api.invite(id, alex.user, other.user)
    await other.api.join(id, other.user)
  }
  await alex.flush(sam)
  const path = 'rooms/' + encodeURIComponent(id) + '/'
  const send = async (h, content, kind = 'm.room.message', status = 200) =>
    (await h.request(path + 'send/' + kind + '/' + randomUUID(), 'PUT', content, status)).event_id
  const view = async (h) =>
    projectTimeline(id, (await h.request(path + 'messages?dir=f&limit=100')).chunk)
  const question = await send(alex, { ...text('Coffee?'), [CONTEXT]: [] })
  await alex.flush(sam)
  await alex.flush(jordan)
  const reply = await send(sam, {
    ...text('Yes'),
    'm.relates_to': { rel_type: 'm.thread', event_id: question },
    [CONTEXT]: contextFor(await view(sam), question),
  })
  await sam.flush(alex)
  await sam.flush(jordan)
  return { alex, sam, jordan, id, path, send, view, question, reply }
}

const transact = (from, to, pdus, status) =>
  from.signed(
    to,
    '/_matrix/federation/v1/send/' + randomUUID(),
    {
      origin: from.serverName,
      origin_server_ts: Date.now(),
      pdus,
      edus: [],
    },
    status,
  )

test('a removal during isolation suppresses late messages, confirmations and redactions without blocking later work', async (t) => {
  const { alex, sam, jordan, id, path, send, view, question, reply } = await conversation(t)
  await send(alex, edit(question, 'Cover my shift?'))
  await alex.flush(sam)
  await alex.flush(jordan)
  const before = (await sam.request('sync')).next_batch
  await alex.api.kick(id, alex.user, sam.user)
  await alex.flush(jordan)
  const confirmation = await send(sam, reconfirmationFor(await view(sam), [reply]), RECONFIRM)
  const offline = await send(sam, text('Isolated'))
  const deletion = await send(sam, { redacts: reply }, 'm.room.redaction')
  const old = await sam.room(id)
  for (const h of [alex, jordan]) {
    const current = await h.room(id)
    const heads = current.graph.heads
    const cursor = (await h.request('sync')).next_batch
    assert.equal(await sam.flush(h), 3)
    const room = await h.room(id)
    assert.deepEqual(room.graph.heads, heads)
    for (const ref of [confirmation, offline, deletion]) {
      assert.equal(room.graph.softFailed[ref], true)
      assert.equal(
        room.events.some((e) => e.event_id === ref),
        false,
      )
      await h.request(path + 'event/' + encodeURIComponent(ref), 'GET', undefined, 404)
    }
    assert.equal((await h.request('sync?since=' + cursor)).rooms.join[id], undefined)
    const original = (await view(h)).find((row) => row.id === reply)
    assert.equal(original.metadata.review, 'needs_review')
    assert.equal(original.text, 'Yes')
    const forged = signNext(
      room,
      {
        type: 'm.room.message',
        sender: sam.user,
        origin_server_ts: Date.now(),
        content: text('After removal'),
      },
      sam.serverName,
      sam.signer,
    )
    await transact(sam, h, [forged], 403)
    assert.equal((await h.room(id)).graph.links[eventId(forged)], undefined)
    await transact(sam, h, [old.graph.pdus[offline]])
  }
  const history = '/_matrix/federation/v1/backfill/' + encodeURIComponent(id) + '?limit=10&v='
  await jordan.signed(alex, history + encodeURIComponent(offline), undefined, 404)
  await alex.flush(sam)
  assert.ok((await sam.request('sync?since=' + before)).rooms.leave[id])
  await sam.request(path + 'messages?dir=f', 'GET', undefined, 403)
  await sam.signed(alex, history + encodeURIComponent(reply), undefined, 403)
  await send(alex, text('Still here'))
  assert.equal(await alex.flush(sam), 0)
  assert.equal(await alex.flush(jordan), 1)
  assert.deepEqual(await view(alex), await view(jordan))
})

test('self-leave and moderator removal converge across opposite arrival orders and restart', async (t) => {
  const { alex, sam, jordan, id, path, send } = await conversation(t)
  await sam.api.leave(id, sam.user)
  await alex.api.kick(id, alex.user, sam.user)
  const kick = (await alex.room(id)).graph.heads[0]
  await sam.flush(jordan)
  await alex.flush(jordan)
  await alex.flush(sam)
  await sam.flush(alex)
  for (const h of [alex, jordan]) {
    h.start()
    const state = await h.request(
      path + 'state/m.room.member/' + encodeURIComponent(sam.user) + '?format=event',
    )
    assert.equal(state.event_id, kick)
    const sync = (await h.request('sync?use_state_after=true')).rooms.join[id]
    assert.equal(sync.state_after.events.find((e) => e.state_key === sam.user).event_id, kick)
    assert.equal((await h.room(id)).graph.destinations.includes(sam.serverName), false)
    await send(h, text('Continues'))
  }
  assert.equal(await jordan.flush(alex), 1)
  assert.equal(await alex.flush(jordan), 1)
  await sam.request(path + 'state', 'GET', undefined, 403)
})

test('same-time edits resolve by event ID, and a confirmation for the other branch stays stale', async (t) => {
  const { alex, sam, jordan, id, send, view, question, reply } = await conversation(t)
  const base = await alex.room(id)
  const stamp = Date.now()
  const edits = ['Cover my shift?', 'Pick me up?']
    .map((body) =>
      signNext(
        base,
        {
          type: 'm.room.message',
          sender: alex.user,
          origin_server_ts: stamp,
          content: edit(question, body),
        },
        alex.serverName,
        alex.signer,
      ),
    )
    .sort((a, b) => (eventId(a) < eventId(b) ? -1 : 1))
  await transact(alex, sam, [edits[0]])
  const stale = await send(sam, reconfirmationFor(await view(sam), [reply]), RECONFIRM)
  await transact(alex, jordan, [edits[1], edits[0]])
  await transact(alex, sam, [edits[1]])
  await sam.flush(jordan)
  assert.deepEqual(await view(sam), await view(jordan))
  for (const h of [sam, jordan]) {
    const rows = await view(h)
    assert.equal(rows.find((r) => r.id === question).metadata.revisionId, eventId(edits[1]))
    assert.equal(rows.find((r) => r.id === reply).metadata.review, 'needs_review')
    assert.ok((await h.room(id)).graph.links[stale])
  }
  const fresh = await send(sam, reconfirmationFor(await view(sam), [reply]), RECONFIRM)
  await sam.flush(jordan)
  assert.equal((await view(jordan)).find((r) => r.id === reply).metadata.reconfirmationId, fresh)
})

test('a late losing state event cannot overwrite current state in either sync format', async (t) => {
  const { alex, sam, jordan, id } = await conversation(t)
  const base = await alex.room(id)
  const kick = (room, reason) =>
    signNext(
      room,
      {
        type: 'm.room.member',
        sender: alex.user,
        state_key: sam.user,
        origin_server_ts: base.events.at(-1).origin_server_ts + 1,
        content: { membership: 'leave', reason },
      },
      alex.serverName,
      alex.signer,
    )
  // A properly signed branch which predates the host's mandatory power and
  // history policy cannot supply a valid authorization state.
  const early = structuredClone(base)
  early.events = early.events.slice(0, 2)
  early.graph.dynamic = false
  early.graph.heads = [early.events[1].event_id]
  await transact(alex, jordan, [kick(early, 'premature')], 403)
  const forks = [kick(base, 'one'), kick(base, 'two')].sort((a, b) =>
    eventId(a) < eventId(b) ? -1 : 1,
  )
  await transact(alex, jordan, [forks[1]])
  const cursor = (await jordan.request('sync')).next_batch
  await transact(alex, jordan, [forks[0]])
  for (const after of [true, false]) {
    const sync = await jordan.request('sync?since=' + cursor + '&use_state_after=' + after)
    const view = sync.rooms.join[id]
    const winner = (after ? view.state_after : view.state).events.find(
      (e) => e.state_key === sam.user,
    )
    assert.equal(winner.event_id, eventId(forks[1]))
    assert.equal(after ? view.state : view.state_after, undefined)
    if (!after) {
      assert.equal(view.timeline.limited, true)
      assert.deepEqual(view.timeline.events, [])
    }
  }
})

test('a late answer cannot accept or decline a different invitation after a removal', async (t) => {
  const [alex, sam] = await membershipHosts(t)
  const id = await alex.api.create(alex.user)
  const root = '/_matrix/federation/'
  const path = encodeURIComponent(id) + '/'
  await alex.api.invite(id, alex.user, sam.user)
  const answers = []
  for (const action of ['join', 'leave']) {
    const { event } = await sam.signed(
      alex,
      root + 'v1/make_' + action + '/' + path + encodeURIComponent(sam.user) + '?ver=11',
    )
    const pdu = signPdu(
      { ...event, origin: sam.serverName, origin_server_ts: Date.now() + 60000 },
      sam.serverName,
      sam.signer,
    )
    answers.push([root + 'v2/send_' + action + '/' + path + encodeURIComponent(eventId(pdu)), pdu])
  }
  await sam.api.join(id, sam.user)
  const joined = await sam.room(id)
  const first = joined.graph.heads[0]
  const retried = [
    root + 'v2/send_join/' + path + encodeURIComponent(first),
    joined.graph.pdus[first],
  ]
  await alex.api.kick(id, alex.user, sam.user)
  await alex.flush(sam)
  await alex.api.invite(id, alex.user, sam.user)
  for (const [uri, pdu] of answers) await sam.signed(alex, uri, pdu, 403)
  // Relaying the same signed answers through /send cannot bypass the check.
  await transact(
    sam,
    alex,
    answers.map(([, pdu]) => pdu),
  )
  for (const [, pdu] of answers)
    assert.equal((await alex.room(id)).graph.softFailed[eventId(pdu)], true)
  await sam.api.join(id, sam.user)
  await sam.signed(alex, ...retried, 403)
})

test('rejoining cannot revive a confirmation, message or redaction queued under a previous membership', async (t) => {
  const { alex, sam, jordan, id, send, view, question, reply } = await conversation(t)
  await send(alex, edit(question, 'Cover my shift?'))
  await alex.flush(sam)
  await alex.flush(jordan)
  await alex.api.kick(id, alex.user, sam.user)
  await alex.flush(jordan)
  const stale = [
    await send(sam, reconfirmationFor(await view(sam), [reply]), RECONFIRM),
    await send(sam, text('Still isolated')),
    await send(sam, { redacts: reply }, 'm.room.redaction'),
  ]
  // Keep Sam's queue offline through the removal and the subsequent join.
  await alex.flush(sam)
  await alex.api.invite(id, alex.user, sam.user)
  await sam.api.join(id, sam.user)
  await alex.flush(jordan)
  for (const host of [alex, jordan]) {
    assert.equal(await sam.flush(host), 3)
    const room = await host.room(id)
    for (const ref of stale) assert.equal(room.graph.softFailed?.[ref], true)
    assert.equal((await view(host)).find((r) => r.id === reply)?.metadata.review, 'needs_review')
  }
  const fresh = await send(sam, text('After rejoining'))
  for (const host of [alex, jordan]) {
    assert.equal(await sam.flush(host), 1)
    assert.ok((await view(host)).some((row) => row.id === fresh))
  }
})
