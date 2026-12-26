// Node 24. Pass Hono, Fastify and Meteor origins. Only fresh lab rooms are modified.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const engines = ['hono', 'fastify', 'meteor']
const databases = ['SQLite', 'ChimeraDB', 'MongoDB']
const bridge = process.env.MATRIX_TEST_BRIDGE === '1'
const transport = bridge ? 'bridge' : 'matrix'
const create = bridge ? { transport } : {}
const context = 'org.mieweb.superchat.context'
const reconfirm = 'org.mieweb.superchat.reconfirm'
const message = 'm.room.message'
const apiRoot = '/_matrix/client/v3/'
const calls = []
let phase = 'arguments'
try {
  const origins = process.argv.slice(2).map((value) => new URL(value).origin)
  assert.equal(origins.length, 3)
  assert.equal(new Set(origins).size, 3)
  async function request(index, method, route, body, headers = {}, denied) {
    const asynchronous = headers.prefer === 'respond-async'
    const signal = AbortSignal.timeout(asynchronous ? 300000 : 120000)
    for (;;) {
      const response = await fetch(origins[index] + route, {
        method,
        redirect: 'error',
        signal,
        headers: { origin: origins[index], 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      })
      calls.push(engines[index] + ' ' + response.status)
      if (denied) {
        await response.body?.cancel()
        assert.ok(denied.includes(response.status))
        return
      }
      assert.ok(response.ok)
      if (response.status !== 202) return response.json()
      assert.ok(asynchronous)
      assert.equal(response.headers.get('retry-after'), '2')
      const { pending } = await response.json()
      assert.ok(typeof pending === 'string' && /^[A-Za-z0-9_-]{43}$/.test(pending))
      // Poll the original operation without submitting the sample request or archive again.
      body = { pending }
      await delay(2000, undefined, { signal })
    }
  }
  function lab(index, action, body) {
    const fresh = action === 'import' || (action === 'open' && body.space === undefined)
    const headers = fresh && !bridge ? { prefer: 'respond-async' } : {}
    return request(index, 'POST', '/matrix/api/' + action, body, headers)
  }
  const names = []
  function checkHost(data, index) {
    assert.equal(data.engine, engines[index])
    assert.equal(data.database, databases[index])
    assert.equal(data.transport, transport)
    assert.match(data.space, /^[0-9a-f]{32}$/)
    assert.ok(data.serverName && data.rooms.length)
    if (!bridge) {
      assert.equal(data.implementation, 'typescript')
      names[index] ??= data.serverName
      assert.equal(data.serverName, names[index])
      for (const room of data.rooms) {
        for (const person of room.people) assert.match(person.mxid, /^@[^:]+:.+$/)
      }
    }
  }
  async function checkOpen(created, owner) {
    checkHost(created, owner)
    for (const other of [0, 1, 2]) {
      if (other === owner) continue
      const view = await lab(other, 'open', { space: created.space })
      checkHost(view, other)
      assert.equal(view.space, created.space)
      if (bridge) assert.equal(view.serverName, created.serverName)
      assert.deepEqual(view.rooms, created.rooms)
    }
  }
  phase = 'cross-host workspace identity'
  const spaces = []
  for (const index of [0, 1, 2]) {
    const result = await lab(index, 'open', create)
    await checkOpen(result, index)
    spaces.push(result)
  }
  assert.equal(new Set(spaces.map((w) => w.space)).size, 3)
  if (!bridge) assert.equal(new Set(names).size, 3)
  console.log(transport, 'opened three workspaces with consistent room IDs and identities.')

  const { space, serverName, rooms } = spaces[0]
  const { id: roomId, people } = rooms.find((r) => r.title === 'Five replies to review')
  const path = 'rooms/' + encodeURIComponent(roomId) + '/'
  const mxid = (actor) =>
    bridge ? '@' + actor + ':' + serverName : people.find((p) => p.id === actor).mxid
  if (!bridge) {
    assert.ok(mxid('jordan').endsWith(':' + names[0]))
    assert.ok(mxid('alex').endsWith(':' + names[1]))
    assert.ok(mxid('sam').endsWith(':' + names[2]))
    for (const i of [0, 1, 2]) {
      await request(i, 'POST', '/matrix/api/internal', { space }, {}, [404])
    }
  }
  phase = 'actor sessions and host isolation'
  async function client(index, actor) {
    const device = await lab(index, 'session', { space, actor, roomId })
    assert.ok(device.access_token)
    assert.equal(device.user_id, mxid(actor))
    const headers = { 'X-Lab-Id': space, authorization: 'Bearer ' + device.access_token }
    const api = (route, body) =>
      request(index, body ? 'PUT' : 'GET', apiRoot + route, body, headers)
    const whoami = apiRoot + 'account/whoami'
    assert.equal((await api('account/whoami')).user_id, device.user_id)
    await request((index + 1) % 3, 'GET', whoami, undefined, headers, [401])
    await request(
      index,
      'GET',
      whoami,
      undefined,
      { ...headers, 'X-Lab-Id': spaces[1].space },
      [401],
    )
    if (!bridge) {
      const other = rooms.find((r) => r.id !== roomId)
      await request(
        index,
        'GET',
        apiRoot + 'rooms/' + encodeURIComponent(other.id) + '/messages?dir=f',
        undefined,
        headers,
        [403, 404],
      )
    }
    return api
  }
  const observer = bridge ? 'sam' : 'jordan'
  if (!bridge) {
    for (const [index, actor] of [observer, 'alex', 'sam'].entries()) {
      const device = await lab(index, 'session', { space, actor, roomId })
      const headers = { 'X-Lab-Id': space, authorization: 'Bearer ' + device.access_token }
      await request(index, 'POST', apiRoot + 'logout', {}, headers)
      await request(index, 'GET', apiRoot + 'account/whoami', undefined, headers, [401])
    }
    console.log(
      'All three hosts revoked their own lab sessions. Reopening the same invitation creates fresh sessions.',
    )
  }
  const clients = await Promise.all([client(0, observer), client(1, 'alex'), client(2, 'sam')])
  function visible(events) {
    if (events.some((e) => e.type === 'm.room.redaction' || e.unsigned?.redacted_because))
      throw new Error('Redacted')
    return events.filter((e) => e.type === message || e.type === reconfirm)
  }
  async function history(api, count) {
    const deadline = Date.now() + 45000
    do {
      const events = visible((await api(path + 'messages?dir=f&limit=100')).chunk)
      if (events.length >= count) {
        assert.equal(events.length, count)
        assert.equal(new Set(events.map((e) => e.event_id)).size, count)
        return events
      }
      await delay(250)
    } while (Date.now() < deadline)
    throw new Error('Incomplete history')
  }
  // Matrix peers can deliver concurrent events in a different order on each peer.
  // Compare the immutable parts and ignore per-reader unsigned metadata.
  const records = (events) =>
    events
      .map(({ event_id, origin_server_ts, type, sender, content }) => ({
        event_id,
        origin_server_ts,
        type,
        sender,
        content,
      }))
      .sort((a, b) => a.event_id.localeCompare(b.event_id))
  phase = 'seeded event convergence'
  const eventIds = async (api) =>
    (await api(path + 'messages?dir=f&limit=100')).chunk.map((event) => event.event_id)
  const bridgeIds = bridge ? await eventIds(clients[0]) : []
  const initial = await Promise.all(clients.map((api) => history(api, 7)))
  const original = initial[0]
  for (const events of initial) assert.deepEqual(records(events), records(original))
  const root = original.find((e) => e.sender === mxid('alex') && !e.content['m.new_content'])
  const answer = original.find((e) => e.sender === mxid('sam') && !e.content['m.new_content'])
  assert.ok(root && answer)
  assert.equal(original.filter((e) => e.sender === mxid('sam')).length, 5)
  const cursors = await Promise.all(
    clients.map(async (api) => {
      const result = await api('sync')
      if (!bridge) assert.deepEqual(Object.keys(result.rooms.join), [roomId])
      assert.ok(result.next_batch)
      return result.next_batch
    }),
  )
  async function watch(i, type) {
    const deadline = Date.now() + 45000
    do {
      const result = await clients[i]('sync?timeout=4500&since=' + encodeURIComponent(cursors[i]))
      cursors[i] = result.next_batch
      const events = visible(result.rooms.join[roomId]?.timeline.events ?? [])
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
      assert.equal(event.sender, mxid(writer === 1 ? 'alex' : 'sam'))
      assert.deepEqual(event.content, content)
      assert.ok(Number.isSafeInteger(event.origin_server_ts))
      assert.equal(event.origin_server_ts, events[0].origin_server_ts)
    }
    return events[0]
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
        context: [{ event_id: root.event_id, revision_id: revision.event_id }],
      },
    ],
  })
  const updated = await Promise.all(clients.map((api) => history(api, 9)))
  for (const [index, events] of updated.entries()) {
    assert.deepEqual(records(events), records([...original, revision, accepted]))
    if (bridge)
      assert.deepEqual(await eventIds(clients[index]), [
        ...bridgeIds,
        revision.event_id,
        accepted.event_id,
      ])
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
    if (!bridge) {
      assert.equal(row.implementation, 'typescript')
      assert.equal(row.serverName, names[index])
    }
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
    /access_token|device_id|authorization|origin_server_ts|revision_id|mxid/i,
  )
  phase = 'Meteor import and Hono re-export'
  const copy = await lab(2, 'import', { archive, ...create })
  await checkOpen(copy, 2)
  assert.notEqual(copy.space, space)
  const importedRoom = copy.rooms.find((r) => r.title === archive.title)
  assert.notEqual(importedRoom.id, roomId)
  const roundtrip = await lab(0, 'export', { space: copy.space, roomId: importedRoom.id })
  assert.deepEqual(roundtrip.archive ?? roundtrip, archive)
  console.log('Three host comparisons and one Fastify → Meteor → Hono archive round trip passed.')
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
