// Local Docker only. Never interrupt a peer serving the public lab.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createMatrixApplicationService } from '@mieweb/matrix-chat-server/application-service'
import {
  CONTEXT,
  RECONFIRM,
  contextFor,
  projectTimeline,
  reconfirmationFor,
} from '@mieweb/matrix-chat-server/revisions'

const container = process.argv[2]
const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
const exec = (...args) => docker('exec', container, ...args)
const python = '/opt/superchat-synapse/bin/python'
assert.equal(
  docker(
    'inspect',
    '--format',
    '{{index .Config.Labels "superchat.disposable"}}',
    container,
  ).trim(),
  'true',
)
const config = JSON.parse(exec('cat', '/etc/superchat-synapse.json'))
const localpart = 'sc_probe_' + randomUUID()
const actors = Object.values(config).map((peer) => {
  const endpoint = docker('port', container, new URL(peer.baseUrl).port + '/tcp').trim()
  assert.match(endpoint, /^127\.0\.0\.1:\d+$/)
  const service = createMatrixApplicationService({
    ...peer,
    prefix: 'sc_',
    baseUrl: 'http://' + endpoint,
  })
  return service.user(localpart)
})
const [one, two, three] = actors
await Promise.all(actors.map((actor) => actor.register()))
const create = async (body) =>
  (
    await one.request('POST', ['createRoom'], {
      body: { room_version: '11', preset: 'private_chat', ...body },
    })
  ).room_id
const join = (user, room) =>
  user.request('POST', ['join', room], { query: { via: config.hono.serverName }, body: {} })
const local = await create({ creation_content: { 'm.federate': false } })
const denied = { status: 403, errcode: 'M_FORBIDDEN' }
await assert.rejects(
  one.request('POST', ['rooms', local, 'invite'], { body: { user_id: two.userId } }),
  denied,
)
await assert.rejects(join(two, local), denied)
await assert.rejects(
  two.request('GET', ['rooms', local, 'messages'], { query: { dir: 'b' } }),
  denied,
)
console.log('A local-only room refused an approved peer’s invite, join and history read.')

const room = await create({ invite: [two.userId, three.userId] })
for (const user of [two, three]) await join(user, room)
const send = async (actor, body, type = 'm.room.message', txn = randomUUID()) =>
  (await actor.request('PUT', ['rooms', room, 'send', type, txn], { body })).event_id
async function timeline(actor, id) {
  const deadline = Date.now() + 45000
  do {
    const { chunk } = await actor.request('GET', ['rooms', room, 'messages'], {
      query: { dir: 'f', limit: '100' },
    })
    if (chunk.some((event) => event.event_id === id)) return chunk
    await delay(200)
  } while (Date.now() < deadline)
  throw Error('Federation did not converge')
}
const text = (body) => ({ body, msgtype: 'm.text' })
const question = await send(one, text('Coffee?'))
const rows = projectTimeline(room, await timeline(two, question))
const reply = await send(two, {
  ...text('Yes'),
  [CONTEXT]: contextFor(rows, question),
  'm.relates_to': { 'm.in_reply_to': { event_id: question } },
})
await Promise.all(actors.map((actor) => timeline(actor, reply)))
process.stdout.write(exec(python, '/setup/isolation.py', room, question))
const signing = () => exec('sha256sum', '/var/lib/superchat-synapse/meteor/signing.key')
const before = signing()
exec('bash', '/setup/docker-peer.sh', 'stop', 'meteor')
const edit = await send(one, {
  ...text('* Lunch?'),
  'm.new_content': text('Lunch?'),
  'm.relates_to': { rel_type: 'm.replace', event_id: question },
})
const pending = projectTimeline(room, await timeline(two, edit))
assert.equal(pending.find((row) => row.id === reply).metadata.review, 'needs_review')
const content = reconfirmationFor(pending, [reply])
const txn = randomUUID()
const confirmation = await send(two, content, RECONFIRM, txn)
await timeline(one, confirmation)
docker('exec', '-d', container, 'bash', '/setup/docker-peer.sh', 'start', 'meteor')
exec(python, '/setup/ready.py')
assert.ok(signing() === before)
assert.equal(await send(two, content, RECONFIRM, txn), confirmation)
// An authenticated request from the recovered server wakes pending deliveries.
await send(three, text('Back online'))
const result = await Promise.all(
  actors.map(async (actor) => {
    const events = await timeline(actor, confirmation)
    const projected = projectTimeline(room, events)
    const replay = [...events].reverse().concat(events)
    assert.deepEqual(projectTimeline(room, replay), projected)
    const final = projected.find((row) => row.id === reply)
    assert.equal(final.metadata.review, 'reconfirmed')
    assert.equal(final.metadata.reconfirmationId, confirmation)
    const members = await actor.request('GET', ['rooms', room, 'joined_members'])
    assert.deepEqual(Object.keys(members.joined).sort(), actors.map((a) => a.userId).sort())
    return [question, reply, edit, confirmation].map((id) => {
      const found = events.filter((e) => e.event_id === id)
      assert.equal(found.length, 1)
      return [id, found[0].origin_server_ts, found[0].sender, found[0].content]
    })
  }),
)
assert.deepEqual(result[0], result[1])
assert.deepEqual(result[1], result[2])
console.log('Reversed and duplicate history produced an identical SuperChat projection.')
console.log(
  'Three independent peers converged after an offline edit, reconfirmation and duplicate transaction. Signing identity, membership, event IDs, times and review status matched.',
)
