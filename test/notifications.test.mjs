import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMatrixServer, createMemoryStorage } from '../dist/index.js'
import { RECONFIRM, projectTimeline, reconfirmationFor } from '../dist/revisions.js'
import { replayArchive } from '../examples/replay/archive.mjs'

const sample = {
  schema: 'superchat/v1',
  title: 'Coffee',
  participants: ['alex', 'sam', 'jay'].map((id) => ({ id, name: id })),
  actions: [
    { actorId: 'alex', command: { type: 'send', text: 'Coffee?' } },
    { actorId: 'sam', command: { type: 'send', text: 'Yes' } },
    { actorId: 'sam', command: { type: 'send', text: 'At noon' } },
    { actorId: 'jay', command: { type: 'send', text: 'OK' } },
    { actorId: 'alex', command: { type: 'edit', messageId: '1', text: 'Dinner?' } },
  ],
}
async function scenario(deliver) {
  const options = {
    serverName: 'local.test',
    storage: createMemoryStorage(),
    identity: { authenticate: (id) => ({ id }), isActive: () => true },
    push: { subscribed: (recipient) => recipient === '@sam:local.test', deliver },
  }
  const chat = createMatrixServer(options)
  const replay = await replayArchive(chat, sample)
  async function api(user, path = 'sync', content, status = 200) {
    const { access_token } = await chat.exchange(user)
    const req = new Request('https://test/_matrix/client/v3/' + path, {
      method: content ? 'PUT' : 'GET',
      headers: { authorization: 'Bearer ' + access_token },
      body: JSON.stringify(content),
    })
    const response = await chat.handle(req)
    assert.equal(response.status, status)
    return response.json()
  }
  return { ...replay, api, chat, other: createMatrixServer(options) }
}

test('private notices are per author and concurrent workers deliver one subscribed push', async () => {
  const deliveries = []
  const { api, chat, other, events, roomId } = await scenario((n) => deliveries.push(n))
  for (const actor of ['alex', 'jay', 'sam']) {
    const { account_data, rooms, next_batch } = await api(actor)
    assert.equal(account_data.events.length, actor === 'alex' ? 0 : 1)
    if (actor !== 'alex')
      assert.equal(account_data.events[0].content.edit_id, events.at(-1).event_id)
    assert.ok(!JSON.stringify(rooms).includes('org.mieweb.superchat.review'))
    assert.deepEqual((await api(actor, 'sync?since=' + next_batch)).account_data.events, [])
  }
  await Promise.all([chat.deliverPending(), other.deliverPending()])
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].recipient, '@sam:local.test')
  assert.equal(deliveries[0].roomId, roomId)
  assert.equal(await other.deliverPending(), 0)
})

test('delivery retry after a lost acknowledgement retains the same idempotency key', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const delivered = new Set()
  let attempts = 0
  const { chat, other } = await scenario((n) => {
    delivered.add(n.deliveryId)
    if (++attempts === 1) throw new Error('Lost acknowledgement')
  })
  await assert.rejects(chat.deliverPending(), /Lost acknowledgement/)
  assert.equal(await other.deliverPending(), 0)
  t.mock.timers.tick(31_000)
  assert.equal(await other.deliverPending(), 1)
  assert.equal(attempts, 2)
  assert.equal(delivered.size, 1)
})

test('bulk confirmation binds the authenticated author to the reviewed revisions across reload', async () => {
  const { api, roomId, messages } = await scenario(() => {})
  const path = 'rooms/' + encodeURIComponent(roomId) + '/send/'
  const replyIds = messages.slice(1, 3).map((row) => row.id)
  const confirmation = reconfirmationFor(messages, replyIds)
  await api('jay', path + RECONFIRM + '/stolen', confirmation, 409)
  const accepted = await api('sam', path + RECONFIRM + '/confirmed', confirmation)
  const read = async () =>
    projectTimeline(roomId, (await api('jay')).rooms.join[roomId].timeline.events).map(
      (row) => row.metadata.review,
    )
  assert.deepEqual(await read(), ['current', 'reconfirmed', 'reconfirmed', 'needs_review'])
  const text = { msgtype: 'm.text', body: 'Lunch?' }
  await api('alex', path + 'm.room.message/second', {
    ...text,
    'm.new_content': text,
    'm.relates_to': { rel_type: 'm.replace', event_id: messages[0].id },
  })
  await api('sam', path + RECONFIRM + '/new', confirmation, 409)
  // The confirmation remains in history but cannot cover a later edit.
  assert.ok(accepted.event_id)
  assert.deepEqual(await read(), ['current', 'needs_review', 'needs_review', 'needs_review'])
})

test('permanent retirement cancels a pending push even with a permissive identity callback', async () => {
  const deliveries = []
  const { chat, other } = await scenario((n) => deliveries.push(n))
  await chat.revokeUser('sam', { retire: true })
  assert.equal(await other.deliverPending(), 0)
  assert.deepEqual(deliveries, [])
})
