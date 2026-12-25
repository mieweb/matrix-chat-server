import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createMemoryStorage, createMatrixServer } from '../dist/index.js'
import {
  CONTEXT,
  RECONFIRM,
  contextFor,
  reconfirmationFor,
  projectTimeline,
} from '../dist/revisions.js'
import { workspaceArchive } from '../examples/public-lab/archive.mjs'
import { replayArchive } from '../examples/replay/archive.mjs'
import { seedRooms } from '../examples/superchat/fixtures.mjs'

const serverName = 'pilot.example.org'
function pilot() {
  const storage = createMemoryStorage()
  const chat = createMatrixServer({
    serverName,
    storage,
    identity: { authenticate: (id) => ({ id }), isActive: () => true },
  })
  const state = () => storage.read(serverName + '/rooms')
  async function send(room, actor, content, type = 'm.room.message') {
    const device = await chat.exchange(actor)
    const path =
      'https://pilot.invalid/_matrix/client/v3/rooms/' +
      encodeURIComponent(room) +
      '/send/' +
      type +
      '/' +
      crypto.randomUUID()
    const result = await chat.handle(
      new Request(path, {
        method: 'PUT',
        headers: { authorization: 'Bearer ' + device.access_token },
        body: JSON.stringify(content),
      }),
    )
    assert.equal(result.status, 200)
    return (await result.json()).event_id
  }
  return { chat, state, send }
}
const people = [
  { id: 'lee', name: 'Lee' },
  { id: 'ren', name: 'Ren' },
]
const source = {
  schema: 'superchat/v1',
  title: 'Train',
  participants: people,
  actions: [{ actorId: 'lee', command: { type: 'send', text: 'At noon?' } }],
}
const body = (text) => ({ msgtype: 'm.text', body: text })
const panel = (id, context) => ({
  ...body('Yes'),
  [CONTEXT]: context,
  'm.relates_to': { 'm.in_reply_to': { event_id: id } },
})
const edit = (id, context) => ({
  ...body('* Later?'),
  'm.new_content': { ...body('Later?'), [CONTEXT]: context },
  'm.relates_to': { rel_type: 'm.replace', event_id: id },
})

test('root-linked panel replies and a batch of five retain their review status without credentials', async () => {
  const { chat, state, send } = pilot()
  const { roomId, messages } = await replayArchive(chat, source)
  const root = messages[0].id
  const answers = []
  for (let i = 0; i < 5; i++)
    answers.push(await send(roomId, 'ren', panel(root, contextFor(messages, root))))
  await send(roomId, 'lee', edit(root, []))
  const rows = projectTimeline(roomId, JSON.parse((await state()).data).rooms[0].events)
  await send(roomId, 'ren', reconfirmationFor(rows, answers), RECONFIRM)
  const archive = workspaceArchive(
    await state(),
    roomId,
    people.map((p) => ({ ...p, access_token: 'secret' })),
  )
  assert.deepEqual(archive.actions.at(-1).command.messageIds, ['2', '3', '4', '5', '6'])
  assert.doesNotMatch(JSON.stringify(archive), /secret|access_token|revision_id|device_id/)
  const replay = await replayArchive(chat, archive)
  assert.ok(replay.messages.slice(1).every((row) => row.metadata.review === 'reconfirmed'))
})

test('reject lost evidence, off-thread replies, edited intermediate premises and unauthorized senders', async () => {
  for (const scenario of ['missing', 'offline', 'thread', 'intermediate', 'forged', 'redacted']) {
    const { chat, state, send } = pilot()
    const { roomId, messages } = await replayArchive(chat, source)
    const root = messages[0].id
    const context = contextFor(messages, root)
    const answer = panel(root, context)
    if (scenario === 'missing') delete answer[CONTEXT]
    if (scenario === 'thread') answer['m.relates_to'] = { rel_type: 'm.thread', event_id: root }
    if (scenario === 'offline') await send(roomId, 'lee', edit(root, []))
    const first = await send(roomId, 'ren', answer)
    if (scenario === 'intermediate') {
      await send(roomId, 'ren', answer)
      await send(roomId, 'ren', edit(first, context))
    }
    const saved = await state()
    const data = JSON.parse(saved.data)
    if (scenario === 'forged') data.rooms[0].events.at(-1).sender = '@ren:foreign.example.org'
    if (scenario === 'redacted') data.rooms[0].events.at(-1).unsigned = { redacted_because: {} }
    assert.throws(
      () => workspaceArchive({ ...saved, data: JSON.stringify(data) }, roomId, people),
      /cannot be exported/,
      scenario,
    )
  }
})

test(
  'all five v1 samples and public fixtures including Riley’s late join',
  { skip: !process.env.SUPERCHAT_SAMPLES },
  async () => {
    const { samples } = await import(pathToFileURL(process.env.SUPERCHAT_SAMPLES))
    assert.equal(samples.length, 5)
    const { chat, state } = pilot()
    for (const sample of samples) {
      const { roomId } = await replayArchive(chat, sample)
      assert.deepEqual(workspaceArchive(await state(), roomId, sample.participants), sample)
    }
    const rooms = await seedRooms(chat, serverName, samples)
    const saved = await state()
    const archive = (i) => workspaceArchive(saved, rooms[i].id, rooms[i].people)
    assert.deepEqual(archive(0), samples[0])
    assert.deepEqual(archive(1).actions, samples[2].actions)
    assert.deepEqual(archive(2), samples[1])
    assert.throws(() => archive(3), /cannot be exported/)
    assert.deepEqual(archive(4).actions, samples[0].actions.slice(0, 1))
  },
)
