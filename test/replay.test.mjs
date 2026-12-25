import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createMemoryStorage, createMatrixServer } from '../dist/index.js'
import { exportArchive, replayArchive, validateArchive } from '../examples/replay/archive.mjs'

const pilot = () =>
  createMatrixServer({
    serverName: 'replay.example.org',
    storage: createMemoryStorage(),
    identity: { authenticate: (id) => ({ id }), isActive: () => true },
    federation: false,
  })
const sample = {
  schema: 'superchat/v1',
  title: 'The river crossing',
  participants: [
    { id: 'lee', name: 'Lee' },
    { id: 'ren', name: '蓮' },
  ],
  actions: [
    { actorId: 'lee', command: { type: 'send', text: 'Take the ferry?' } },
    { actorId: 'ren', command: { type: 'send', text: 'はい' } },
    { actorId: 'lee', command: { type: 'edit', messageId: '1', text: 'Take the bridge?' } },
    { actorId: 'ren', command: { type: 'reconfirm', messageIds: ['2'] } },
    { actorId: 'lee', command: { type: 'send', text: 'Tomorrow?' } },
    { actorId: 'lee', command: { type: 'edit', messageId: '5', text: 'Friday?' } },
  ],
}
const summary = (rows) =>
  rows.map((row) => ({
    sender: row.participantId,
    text: row.text,
    versions: row.revisions.map((v) => v.text),
    review: row.metadata.review,
  }))
async function roundTrip(source) {
  const chat = pilot()
  const first = await replayArchive(chat, source)
  assert.deepEqual(exportArchive(first.events), source)
  await delay(2)
  const second = await replayArchive(chat, JSON.stringify(first.archive))
  assert.deepEqual(second.archive, source)
  assert.notEqual(second.roomId, first.roomId)
  assert.notEqual(second.messages[0].time, first.messages[0].time)
  assert.deepEqual(summary(second.messages), summary(first.messages))
  const originalIds = new Set(first.events.map((e) => e.event_id))
  assert.ok(second.events.every((event) => !originalIds.has(event.event_id)))
  assert.doesNotMatch(
    JSON.stringify(second.archive),
    /access_token|device_id|revision_id|origin_server_ts/,
  )
  return first
}

test('replay remaps one-based action IDs and reconstructs a portable archive from room history', async () => {
  const result = await roundTrip(sample)
  assert.deepEqual(
    result.messages.map((row) => row.metadata.review),
    ['current', 'reconfirmed', 'current'],
  )
  assert.equal(result.messages[2].text, 'Friday?')
  assert.equal(result.messages[1].participantId, '@ren:replay.example.org')
  const redacted = structuredClone(result.events)
  redacted.at(-1).unsigned = { redacted_because: {} }
  assert.throws(() => exportArchive(redacted))
  const unknown = structuredClone(result.events)
  delete unknown.find((e) => e.event_id === result.messages[1].id).content[
    'org.mieweb.superchat.context'
  ]
  assert.throws(() => exportArchive(unknown))
})

test('reject invalid edits or confirmations before exchanging any account session', async () => {
  const chat = { exchange: () => assert.fail('unexpected login') }
  for (const command of [
    { type: 'edit', messageId: '2', text: 'Forged' },
    { type: 'edit', messageId: '3', text: 'An edit cannot be edited' },
    { type: 'reconfirm', messageIds: ['2'] },
    { type: 'reconfirm', messageIds: ['5', '5'] },
  ]) {
    const source = { ...sample, actions: [...sample.actions, { actorId: 'lee', command }] }
    await assert.rejects(replayArchive(chat, source), /Invalid or unsupported/)
  }
  const source = structuredClone(sample)
  source.access_token = 'secret'
  source.participants[0].session = 'secret'
  source.actions[0].command.authorization = 'secret'
  assert.deepEqual(validateArchive(source), sample)
  const result = await replayArchive(pilot(), source, (id) => 'fixture-' + id)
  assert.doesNotMatch(JSON.stringify(result), /secret/)
  assert.deepEqual(result.archive, sample)
})

test('preflight expanded review references before login and keep a fitting batch atomic', async () => {
  const bulk = (count) => ({
    ...sample,
    actions: [
      sample.actions[0],
      ...Array(count).fill(sample.actions[1]),
      sample.actions[2],
      {
        actorId: 'ren',
        command: {
          type: 'reconfirm',
          messageIds: Array.from({ length: count }, (_, i) => String(i + 2)),
        },
      },
    ],
  })
  const noLogin = { exchange: () => assert.fail('unexpected login') }
  for (const count of [32, 35]) {
    await assert.rejects(replayArchive(noLogin, bulk(count)), /64 KiB/)
  }
  const { events, messages } = await replayArchive(pilot(), bulk(31))
  const confirmations = events.filter((event) => event.type === 'org.mieweb.superchat.reconfirm')
  assert.equal(confirmations.length, 1)
  assert.equal(confirmations[0].content.replies.length, 31)
  assert.ok(messages.slice(1).every((row) => row.metadata.review === 'reconfirmed'))
})

test('replay all five external v1 fixtures', { skip: !process.env.SUPERCHAT_SAMPLES }, async () => {
  const { samples } = await import(pathToFileURL(process.env.SUPERCHAT_SAMPLES))
  assert.equal(samples.length, 5)
  for (const source of samples) await roundTrip(source)
})
