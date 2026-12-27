import assert from 'node:assert/strict'
import test from 'node:test'
import { createMatrixServer, createMemoryStorage } from '../dist/index.js'

const serverName = 'hospital.example.org'
const mxid = (name) => '@' + name + ':' + serverName
const text = (body) => ({ msgtype: 'm.text', body })
const edit = (event_id, body) => ({
  ...text('* ' + body),
  'm.relates_to': { rel_type: 'm.replace', event_id },
  'm.new_content': text(body),
})

function fixture() {
  const options = {
    serverName,
    storage: createMemoryStorage(),
    federation: false,
    identity: { authenticate: async (id) => ({ id }), isActive: async () => true },
  }
  let server = createMatrixServer(options)
  async function device(id) {
    const { access_token } = await server.exchange(id)
    return async (method, path, body, status = 200) => {
      const response = await server.handle(
        new Request('https://local/_matrix/client/v3/' + path, {
          method,
          headers: { authorization: 'Bearer ' + access_token, 'content-type': 'application/json' },
          body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
        }),
      )
      const result = await response.json()
      assert.equal(response.status, status, method + ' ' + path + ' ' + JSON.stringify(result))
      return result
    }
  }
  return {
    device,
    restart: () => {
      server = createMatrixServer(options)
    },
  }
}

test('private state, local invites and both join paths grant shared history only after joining', async () => {
  const { device } = fixture()
  const alice = await device('alice')
  const sam = await device('sam')
  const { room_id } = await alice('POST', 'createRoom', {
    name: 'Cafe ☕',
    invite: [mxid('sam')],
    is_direct: true,
  })
  const room = 'rooms/' + room_id
  const state = await alice('GET', room + '/state')
  const [create] = state
  assert.equal(create.type, 'm.room.create')
  assert.equal(room_id, '!' + create.event_id.slice(1))
  assert.equal(create.content['m.federate'], false)
  assert.equal(create.content.room_version, '12')
  assert.deepEqual(await alice('GET', room + '/state/m.room.join_rules'), { join_rule: 'invite' })
  assert.deepEqual(await alice('GET', room + '/state/m.room.history_visibility'), {
    history_visibility: 'shared',
  })
  assert.equal((await alice('GET', room + '/state/m.room.name')).name, 'Cafe ☕')
  const { event_id } = await alice('PUT', room + '/send/m.room.message/question', text('Coffee?'))
  await sam('GET', room + '/messages?dir=b', undefined, 403)
  await sam('GET', room + '/event/' + event_id, undefined, 403)
  assert.deepEqual(await sam('GET', 'joined_rooms'), { joined_rooms: [] })
  await sam('POST', room + '/leave')
  await sam('POST', 'join/' + room_id, {}, 403)
  await alice('POST', room + '/invite', { user_id: mxid('sam') })
  assert.deepEqual(await sam('POST', 'join/' + room_id), { room_id })
  assert.deepEqual(await sam('POST', room + '/join'), { room_id })
  assert.deepEqual(await sam('GET', 'joined_rooms'), { joined_rooms: [room_id] })
  assert.equal((await sam('GET', room + '/event/' + event_id)).content.body, 'Coffee?')
  const { chunk } = await alice('GET', room + '/members?membership=join')
  assert.deepEqual(chunk.map((e) => e.state_key).sort(), [mxid('alice'), mxid('sam')])
})

test('membership and power checks guard new messages, history, state and retries after removal', async () => {
  const { device } = fixture()
  const alice = await device('alice')
  const sam = await device('sam')
  const other = await device('other')
  const { room_id } = await alice('POST', 'createRoom', { invite: [mxid('sam')] })
  const room = 'rooms/' + room_id
  await other('POST', room + '/join', {}, 403)
  await sam('POST', room + '/join')
  await sam('POST', room + '/invite', { user_id: mxid('other') }, 403)
  await sam('POST', room + '/kick', { user_id: mxid('alice') }, 403)
  const path = room + '/send/m.room.message/outgoing'
  await sam('PUT', path, text('Yes'))
  await alice('POST', room + '/kick', { user_id: mxid('sam'), reason: 'Membership ended' })
  const { event_id } = await alice('PUT', path, text('Private update'))
  for (const reader of [sam, other]) {
    await reader('PUT', path, text('Duplicate'), 403)
    await reader('PUT', path + '-new', text('New'), 403)
    for (const suffix of ['event/' + event_id, 'messages?dir=f', 'state', 'members']) {
      await reader('GET', room + '/' + suffix, undefined, 403)
    }
  }
  const leave = await alice('GET', room + '/state/m.room.member/' + mxid('sam'))
  assert.deepEqual(leave, { membership: 'leave', reason: 'Membership ended' })
})

test('a transaction retries once per user, device, room and endpoint, even after restart', async () => {
  const { device, restart } = fixture()
  const alice = await device('alice')
  const otherDevice = await device('alice')
  const sam = await device('sam')
  const { room_id } = await alice('POST', 'createRoom', { invite: [mxid('sam')] })
  const room = 'rooms/' + room_id
  await sam('POST', room + '/join')
  const send = '/send/m.room.message/shared'
  const first = await alice('PUT', room + send, { ...text('A'), sender: mxid('sam') })
  restart()
  assert.deepEqual(await alice('PUT', room + send, text('Lost response retry')), first)
  const second = await otherDevice('PUT', room + send, text('B'))
  const third = await sam('PUT', room + send, text('C'))
  const copy = await alice('POST', 'createRoom')
  const fourth = await alice('PUT', 'rooms/' + copy.room_id + send, text('D'))
  const { chunk } = await sam('GET', room + '/messages?dir=b&limit=3')
  assert.deepEqual(
    chunk.map((e) => e.content.body),
    ['C', 'B', 'A'],
  )
  assert.equal(chunk[2].sender, mxid('alice'))
  assert.ok(chunk.every((e) => !e.unsigned?.transaction_id))
  const redacted = await alice('PUT', room + '/redact/' + first.event_id + '/shared', {})
  assert.equal(new Set([first, second, third, fourth, redacted].map((e) => e.event_id)).size, 5)
})

test('history cursors cross page boundaries without overlap, including a concurrent append', async () => {
  const { device } = fixture()
  const alice = await device('alice')
  const { room_id } = await alice('POST', 'createRoom')
  const room = 'rooms/' + room_id
  const send = (body) => alice('PUT', room + '/send/m.room.message/' + body, text(body))
  for (const body of ['one', 'two', 'three']) await send(body)
  const page = (query) => alice('GET', room + '/messages?' + query)
  const newest = await page('dir=b&limit=2')
  assert.deepEqual(
    newest.chunk.map((e) => e.content.body),
    ['three', 'two'],
  )
  await send('four')
  const older = await page('dir=b&from=' + newest.end)
  assert.equal(older.chunk[0].content.body, 'one')
  assert.equal(older.end, undefined)
  const all = await page('dir=f&limit=100')
  assert.deepEqual(
    [...older.chunk].reverse().concat([...newest.chunk].reverse()),
    all.chunk.slice(0, -1),
  )
  const forward = await page('dir=f&from=' + newest.end + '&to=' + newest.start)
  assert.deepEqual(
    forward.chunk.map((e) => e.content.body),
    ['two', 'three'],
  )
  assert.equal(forward.end, undefined)
  for (const query of ['dir=b&from=-1', 'dir=b&from=bad', 'dir=x', 'dir=f&limit=0'])
    await alice('GET', room + '/messages?' + query, undefined, 400)
})

test('edits require the original author and the same room, and redaction scrubs all reads', async () => {
  const { device, restart } = fixture()
  const alice = await device('alice')
  const sam = await device('sam')
  const { room_id } = await alice('POST', 'createRoom', { invite: [mxid('sam')] })
  const room = 'rooms/' + room_id
  await sam('POST', room + '/join')
  const send = room + '/send/m.room.message/'
  const original = await sam('PUT', send + 'a', text('Before'))
  const replacement = edit(original.event_id, 'After')
  await alice('PUT', send + 'b', replacement, 403)
  const other = await sam('POST', 'createRoom')
  await sam('PUT', 'rooms/' + other.room_id + '/send/m.room.message/b', replacement, 404)
  const changed = await sam('PUT', send + 'b', replacement)
  await sam('PUT', send + 'nested', edit(changed.event_id, 'Nested'), 400)
  const prior = await alice('GET', room + '/event/' + original.event_id)
  assert.equal(prior.content.body, 'Before')
  const redact = room + '/redact/' + original.event_id + '/remove'
  const result = await alice('PUT', redact, { reason: 'Removed' })
  restart()
  assert.deepEqual(await alice('PUT', redact), result)
  const scrubbed = await sam('GET', room + '/event/' + original.event_id)
  assert.deepEqual(scrubbed.content, {})
  assert.equal(scrubbed.unsigned.redacted_because.event_id, result.event_id)
  assert.doesNotMatch(
    JSON.stringify(await sam('GET', room + '/messages?dir=b&limit=100')),
    /Before/,
  )
  await sam('PUT', send + 'c', replacement, 400)
})

test('unsupported room options, encryption and remote identities cannot weaken private rooms', async () => {
  const { device } = fixture()
  const alice = await device('alice')
  for (const body of [
    { visibility: 'public' },
    { preset: 'trusted_private_chat' },
    { room_version: '11' },
    { creation_content: { 'm.federate': true } },
    { power_level_content_override: { invite: 0 } },
    { initial_state: [{ type: 'm.room.encryption', content: {} }] },
  ])
    await alice('POST', 'createRoom', body, 400)
  assert.deepEqual(await alice('GET', 'joined_rooms'), { joined_rooms: [] })
  const { room_id } = await alice('POST', 'createRoom')
  await alice('POST', 'rooms/' + room_id + '/invite', { user_id: '@sam:remote.example' }, 403)
  await alice('PUT', 'rooms/' + room_id + '/send/m.room.encrypted/a', text('secret'), 400)
})
