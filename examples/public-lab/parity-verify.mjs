// Node 24. Run with three origins in Hono, Fastify, Meteor order. Only fresh lab rooms are modified.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const engines = ['hono', 'fastify', 'meteor']
const databases = ['SQLite', 'ChimeraDB', 'MongoDB']
const context = 'org.mieweb.superchat.context'
const reconfirm = 'org.mieweb.superchat.reconfirm'
const message = 'm.room.message'
const calls = []
let phase = 'arguments'
try {
  const origins = process.argv.slice(2).map((value) => new URL(value).origin)
  assert.equal(origins.length, 3)
  assert.equal(new Set(origins).size, 3)
  async function request(index, method, path, body, headers = {}) {
    const response = await fetch(origins[index] + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(25000),
      headers: { origin: origins[index], 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    calls.push(engines[index] + ' ' + response.status)
    assert.ok(response.ok)
    return response.json()
  }
  const lab = (index, action, body) => request(index, 'POST', '/matrix/api/' + action, body)
  const ids = (workspace) => workspace.rooms.map((room) => room.id)
  function checkHost(data, index) {
    assert.equal(data.engine, engines[index])
    assert.equal(data.database, databases[index])
    assert.match(data.space, /^[0-9a-f]{32}$/)
    assert.ok(data.serverName && data.rooms.length)
  }
  async function checkOpen(created, owner) {
    checkHost(created, owner)
    for (const other of [0, 1, 2]) {
      if (other === owner) continue
      const view = await lab(other, 'open', { space: created.space })
      checkHost(view, other)
      assert.equal(view.space, created.space)
      assert.equal(view.serverName, created.serverName)
      assert.deepEqual(ids(view), ids(created))
    }
  }
  phase = 'cross-host workspace identity'
  const rooms = []
  for (const index of [0, 1, 2]) {
    const result = await lab(index, 'open', {})
    await checkOpen(result, index)
    rooms.push(result)
  }
  assert.equal(new Set(rooms.map((w) => w.space)).size, 3)
  console.log(
    'All hosts created distinct workspaces and reopened the same room IDs and server name across peers.',
  )
  const { space, serverName } = rooms[0]
  const roomId = rooms[0].rooms.find((r) => r.title === 'Five replies to review').id
  const path = 'rooms/' + encodeURIComponent(roomId) + '/'
  phase = 'independent actor sessions and authorized history'
  async function client(index, actor) {
    const device = await lab(index, 'session', { space, actor })
    assert.ok(device.access_token)
    assert.equal(device.user_id, '@' + actor + ':' + serverName)
    const api = (route, body) =>
      request(index, body ? 'PUT' : 'GET', '/_matrix/client/v3/' + route, body, {
        'X-Lab-Id': space,
        authorization: 'Bearer ' + device.access_token,
      })
    assert.equal((await api('account/whoami')).user_id, device.user_id)
    return api
  }
  const clients = await Promise.all([client(0, 'sam'), client(1, 'alex'), client(2, 'sam')])
  const history = async (api) => (await api(path + 'messages?dir=f&limit=100')).chunk
  const original = await history(clients[0])
  const clean = (events) =>
    !events.some((e) => e.type === 'm.room.redaction' || e.unsigned?.redacted_because)
  if (!clean(original)) throw new Error('Redacted')
  const [root, answer] = original.filter((e) => e.type === message && !e.content['m.new_content'])
  assert.equal(root.sender, '@alex:' + serverName)
  assert.equal(answer.sender, '@sam:' + serverName)
  const cursors = await Promise.all(clients.map(async (api) => (await api('sync')).next_batch))
  async function watch(i, type) {
    const deadline = Date.now() + 18000
    do {
      const result = await clients[i]('sync?timeout=4500&since=' + encodeURIComponent(cursors[i]))
      cursors[i] = result.next_batch
      const events = result.rooms.join[roomId]?.timeline.events ?? []
      if (!clean(events)) throw new Error('Redacted')
      const found = events.filter((e) => e.type === type)
      if (found.length) {
        assert.equal(found.length, 1)
        return found[0]
      }
      await delay(80)
    } while (Date.now() < deadline)
    throw new Error('Timed out')
  }
  async function broadcast(writer, type, content) {
    const txn = path + 'send/' + type + '/' + randomUUID()
    const send = async () => {
      await delay(150)
      return clients[writer](txn, content)
    }
    const [result, ...events] = await Promise.all([
      send(),
      ...clients.map((_, i) => watch(i, type)),
    ])
    for (const event of events) {
      assert.equal(event.event_id, result.event_id)
      assert.equal(event.sender, '@' + (writer === 1 ? 'alex' : 'sam') + ':' + serverName)
      assert.deepEqual(event.content, content)
      assert.equal(event.origin_server_ts, events[0].origin_server_ts)
    }
    return result.event_id
  }
  phase = 'live Fastify edit'
  const body = 'Can we move the picnic to Monday instead?'
  const revision = await broadcast(1, message, {
    msgtype: 'm.text',
    body: '* ' + body,
    'm.new_content': { msgtype: 'm.text', body, [context]: [] },
    'm.relates_to': { rel_type: 'm.replace', event_id: root.event_id },
  })
  phase = 'live Meteor reconfirmation'
  const accepted = await broadcast(2, reconfirm, {
    replies: [
      {
        event_id: answer.event_id,
        revision_id: answer.event_id,
        context: [{ event_id: root.event_id, revision_id: revision }],
      },
    ],
  })
  const updated = await Promise.all(clients.map(history))
  for (const events of updated) {
    if (!clean(events)) throw new Error('Redacted')
    assert.deepEqual(
      events.map((e) => e.event_id),
      [...original.map((e) => e.event_id), revision, accepted],
    )
  }
  console.log(
    'Fastify edit and Meteor reconfirmation matched via live sync and history on all three hosts.',
  )
  phase = 'compare and v1 export'
  const compare = await lab(0, 'compare', { space, roomId })
  assert.equal(compare.results.length, 3)
  for (const [index, engine] of engines.entries()) {
    const row = compare.results.find((r) => r.engine === engine)
    assert.equal(row.database, databases[index])
    assert.equal(row.match, true)
  }
  const exported = await lab(1, 'export', { space, roomId })
  const archive = exported.archive ?? exported
  assert.equal(archive.schema, 'superchat/v1')
  assert.equal(archive.actions.at(-2).command.text, body)
  assert.equal(archive.actions.at(-1).command.type, 'reconfirm')
  assert.equal(archive.actions.at(-1).actorId, 'sam')
  assert.doesNotMatch(
    JSON.stringify(archive),
    /access_token|device_id|authorization|origin_server_ts|revision_id/i,
  )
  phase = 'Meteor import and Hono re-export'
  const copy = await lab(2, 'import', { archive })
  await checkOpen(copy, 2)
  assert.notEqual(copy.space, space)
  const importedRoom = copy.rooms.find((r) => r.title === archive.title)
  assert.notEqual(importedRoom.id, roomId)
  const roundtrip = await lab(0, 'export', { space: copy.space, roomId: importedRoom.id })
  assert.deepEqual(roundtrip.archive ?? roundtrip, archive)
  console.log(
    'Three database comparisons and one Fastify → Meteor → Hono archive round trip passed.',
  )
} catch (error) {
  if (error.message === 'Redacted') {
    console.log('Redacted history skipped. No further writes or archive operations attempted.')
    process.exitCode = 2
  } else {
    // No exception text, bodies, authentication headers, room or workspace IDs in output.
    const line = /parity-verify[.]mjs:(\d+)/.exec(error.stack)?.[1] ?? 'unknown'
    console.error(
      'Failed during',
      phase,
      'at line',
      line,
      'Recent HTTP statuses',
      calls.slice(-6).join(', '),
    )
    process.exitCode = 1
  }
}
