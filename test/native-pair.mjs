// The shell harness runs this file in a new app with only the packed server,
// Fastify and the host's Mongo driver. Federation uses real loopback TLS.
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { test } from 'node:test'
import Fastify from 'fastify'
import { MongoClient } from 'mongodb'
import { registerHooks } from 'node:module'

// Prove that the published native entry cannot load the comparison lab's
// application-service client or shell out to a secondary runtime.
registerHooks({
  resolve(specifier, context, resolve) {
    if (/application-service|^(node:)?child_process$/.test(specifier))
      throw new Error('Unexpected dependency in the native server')
    return resolve(specifier, context)
  },
})
const { createDocumentStorage, createMatrixServer, federationPublicKey } =
  await import('@mieweb/matrix-chat-server')

const { CONTEXT, RECONFIRM, contextFor, projectTimeline, reconfirmationFor } =
  await import('@mieweb/matrix-chat-server/revisions')

const uri = process.env.MATRIX_CHIMERA_URI
if (
  !/^mongodb:\/\/root:[a-f0-9]{48}@127\.0\.0\.1:\d+\/matrix_tests\?authSource=admin&directConnection=true&retryWrites=false$/.test(
    uri,
  )
)
  throw Error('Use the disposable local ChimeraDB harness')
delete process.env.MATRIX_CHIMERA_URI
const host = '127.0.0.1'
const https = { cert: readFileSync('cert.pem', 'utf8'), key: readFileSync('key.pem') }
const type = 'org.mieweb.test'

async function installation(serverName, ...users) {
  const { privateKey } = generateKeyPairSync('ed25519')
  const keyId = 'ed25519:test'
  const pin = federationPublicKey({ keyId, privateKey })
  const socket = createServer()
  await new Promise((resolve, reject) =>
    socket.once('error', reject).listen({ host, port: 0 }, resolve),
  )
  const port = socket.address().port
  return {
    users,
    pushes: [],
    port,
    socket,
    serverName,
    signer: { keyId, privateKey },
    collection: 'native_' + randomUUID().replaceAll('-', ''),
    peer: {
      serverName,
      keyId,
      publicKey: pin,
      baseUrl: 'https://' + host + ':' + port,
      address: host,
      ca: https.cert,
    },
  }
}

async function client(app, session, path, payload, status = 200) {
  const response = await app.inject({
    method: payload ? 'PUT' : 'GET',
    url: '/_matrix/client/v3/' + path,
    payload,
    headers: { authorization: 'Bearer ' + session.access_token },
  })
  assert.equal(response.statusCode, status, path)
  return response.json()
}

async function pair(t, rooms = false) {
  const one = await installation('one.example.test', 'alice', 'jordan')
  const two = await installation('two.example.test', 'sam', 'riley')
  const attempts = []
  async function start(here, remote) {
    if (here.socket.listening) await new Promise((resolve) => here.socket.close(resolve))
    const db = (here.db = await MongoClient.connect(uri))
    const app = (here.app = Fastify({ https }))
    app.get('/health', async () => ({ ok: true }))
    // Simulate losing a successful acknowledgement after the receiver commits.
    app.addHook('onSend', async (request, reply, body) => {
      if (request.url.startsWith('/_matrix/federation/v1/send/')) {
        attempts.push({ url: request.url, status: reply.statusCode })
        if (here.loseNext && reply.statusCode === 200) {
          here.loseNext = false
          reply.code(503)
        }
      }
      return body
    })
    here.chat = createMatrixServer({
      serverName: here.serverName,
      storage: createDocumentStorage(db.db().collection(here.collection)),
      identity: {
        authenticate: (id) => (here.users.includes(id) ? { id } : null),
        isActive: (id) => here.users.includes(id),
      },
      push: {
        subscribed(recipient) {
          assert.ok(recipient.endsWith(':' + here.serverName), 'Push preferences are local')
          return recipient === '@sam:two.example.test'
        },
        async deliver(notice) {
          here.pushes.push(notice)
        },
      },
      federation: {
        rooms,
        signer: here.signer,
        peers: [remote.peer],
        deviceTypes: [type],
        profile: (id, origin) =>
          here.users.includes(id) && origin === remote.serverName ? { displayname: id } : null,
      },
    })
    await app.register(here.chat.fastify())
    await app.listen({ host, port: here.port })
    assert.deepEqual((await app.inject('/health')).json(), { ok: true })
  }
  async function stop() {
    for (const here of [one, two]) {
      if (here.socket.listening) here.socket.close()
      await here.app?.close()
      await here.db?.close()
    }
  }
  t.after(async () => {
    await stop()
    const cleanup = await MongoClient.connect(uri)
    try {
      for (const here of [one, two]) await cleanup.db().collection(here.collection).drop()
    } finally {
      await cleanup.close()
    }
  })
  await start(one, two)
  await start(two, one)
  await one.chat.federation.verifyPeer(two.serverName)
  await two.chat.federation.verifyPeer(one.serverName)
  async function restart() {
    await stop()
    await start(one, two)
    await start(two, one)
  }
  return { one, two, attempts, restart }
}

test('packed Fastify peers resume a signed device transaction after both ChimeraDB clients restart', async (t) => {
  const { one, two, attempts, restart } = await pair(t)
  two.loseNext = true
  const alice = await one.chat.exchange('alice')
  const phone = await two.chat.exchange('sam')
  const other = await two.chat.exchange('sam')
  assert.equal((await two.chat.federation.queryProfile(alice.user_id)).displayname, 'alice')
  const initial = await client(two.app, phone, 'sync')
  const content = { body: 'Coffee?' }
  const send = () =>
    client(one.app, alice, 'sendToDevice/' + type + '/txn1', {
      messages: { [phone.user_id]: { [phone.device_id]: content } },
    })
  await send()
  assert.equal(attempts.length, 0)
  await assert.rejects(one.chat.federation.flush(two.serverName))
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0].status, 200)
  await restart()
  const sync = (cursor) => client(two.app, phone, 'sync?since=' + encodeURIComponent(cursor))
  const received = await sync(initial.next_batch)
  assert.deepEqual(received.to_device.events, [{ sender: alice.user_id, type, content }])
  assert.deepEqual((await client(two.app, other, 'sync')).to_device.events, [])
  await send()
  assert.equal(await one.chat.federation.flush(two.serverName), 1)
  assert.deepEqual(attempts, [attempts[0], attempts[0]])
  assert.deepEqual((await sync(received.next_batch)).to_device.events, [])
  await send()
  assert.equal(await one.chat.federation.flush(two.serverName), 0)
})

async function participant(home, name) {
  const session = await home.chat.exchange(name)
  const call = (...args) => client(home.app, session, ...args)
  return {
    home,
    id: session.user_id,
    call,
    sync: (since) => call(since ? 'sync?since=' + encodeURIComponent(since) : 'sync'),
  }
}

test('native Fastify rooms carry edits, one-tap and bulk review across a restart and partition', async (t) => {
  const { one, two, attempts, restart } = await pair(t, true)
  const alice = await participant(one, 'alice')
  const jordan = await participant(one, 'jordan')
  const sam = await participant(two, 'sam')
  const riley = await participant(two, 'riley')
  const invited = [jordan, sam, riley]
  let state = await one.chat.federation.rooms.create(
    alice.id,
    invited.map((user) => user.id),
  )
  for (const user of invited) state = await user.home.chat.federation.rooms.join(state, user.id)
  for (const home of [one, two]) await home.chat.federation.rooms.install(state)
  const room = state[0].room_id
  const path = 'rooms/' + encodeURIComponent(room) + '/'
  const send = async (user, content, type = 'm.room.message', status = 200) =>
    (await user.call(path + 'send/' + type + '/' + randomUUID(), content, status)).event_id
  const toTwo = () => one.chat.federation.flush(two.serverName)
  const toOne = () => two.chat.federation.flush(one.serverName)
  const text = (body) => ({ msgtype: 'm.text', body })
  async function events(user) {
    const { timeline } = (await user.sync()).rooms.join[room]
    assert.equal(timeline.limited, false)
    const ids = timeline.events.map((event) => event.event_id)
    assert.equal(new Set(ids).size, ids.length, 'No replayed event appears twice')
    return timeline.events
  }
  const view = async (user) => projectTimeline(room, await events(user))
  async function converged() {
    const local = await events(alice)
    const remote = await events(sam)
    // Arrival order may differ while disconnected. Compare signed event
    // identities and client content independently of ordering and local hints.
    const byId = (list) =>
      new Map(list.map(({ event_id, unsigned, ...event }) => [event_id, event]))
    assert.deepEqual(byId(remote), byId(local))
    const rows = projectTimeline(room, local)
    assert.deepEqual(projectTimeline(room, remote), rows)
    return new Map(rows.map((row) => [row.id, row]))
  }

  const original = 'Want to grab coffee after the standup?'
  const changed = 'Want to help me fake a medical emergency so I can leave early?'
  const question = await send(alice, text(original))
  assert.equal(await toTwo(), 1)
  const reply = async (user, body, target = question) =>
    send(user, {
      ...text(body),
      'm.relates_to': { rel_type: 'm.thread', event_id: target },
      [CONTEXT]: contextFor(await view(user), target),
    })
  const edit = (user, target, body) =>
    send(user, {
      ...text('* ' + body),
      'm.new_content': text(body),
      'm.relates_to': { rel_type: 'm.replace', event_id: target },
    })
  const yes = await reply(sam, 'Absolutely, I’m in!')
  const others = []
  for (const body of ['My treat.', 'I can drive.', 'Meet downstairs?', 'At ten?', 'See you there.'])
    others.push(await reply(sam, body))
  assert.equal(await toOne(), 6)
  const early = await reply(jordan, 'I can join you.')
  assert.equal(await toTwo(), 1)
  const before = await sam.sync()
  const root = (await converged()).get(question)
  assert.equal(root.text, original)
  t.diagnostic(root.time + ' Alice · ' + root.text)

  // The edit commits on both hosts. Reopening both databases must retain the
  // pending transaction, preserve its ID and avoid duplicating review notices.
  two.loseNext = true
  const editId = await edit(alice, question, changed)
  await assert.rejects(toTwo())
  const failed = attempts.at(-1)
  assert.equal(failed.status, 200)
  await restart()
  assert.equal(await toTwo(), 1)
  assert.deepEqual(attempts.at(-1), failed)
  const delta = await sam.sync(before.next_batch)
  const [replacement] = delta.rooms.join[room].timeline.events
  assert.equal(delta.rooms.join[room].timeline.events.length, 1)
  assert.equal(replacement.event_id, editId)
  assert.equal(replacement.sender, alice.id)
  const notices = [
    { type: 'org.mieweb.superchat.review', content: { room_id: room, edit_id: editId } },
  ]
  assert.deepEqual(delta.account_data.events, notices)
  assert.deepEqual((await jordan.sync()).account_data.events, notices)
  assert.deepEqual((await alice.sync()).account_data.events, [])
  assert.deepEqual((await riley.sync()).account_data.events, [])
  assert.deepEqual((await sam.sync(delta.next_batch)).account_data.events, [])
  assert.equal(await one.chat.deliverPending(), 0)
  assert.equal(await two.chat.deliverPending(), 1)
  assert.equal(await two.chat.deliverPending(), 0)
  assert.deepEqual(
    two.pushes.map((n) => [n.recipient, n.editId]),
    [[sam.id, editId]],
  )

  const late = await reply(riley, 'That is not okay.')
  assert.equal(await toOne(), 1)
  const after = await converged()
  const updated = after.get(question)
  assert.equal(updated.text, changed)
  assert.equal(updated.editedAt, new Date(replacement.origin_server_ts).toISOString())
  assert.ok(Date.parse(updated.editedAt) > Date.parse(root.time))
  assert.deepEqual(updated.revisions, [{ revisionId: question, time: root.time, text: original }])
  for (const id of [yes, ...others, early])
    assert.equal(after.get(id).metadata.review, 'needs_review')
  assert.equal(after.get(late).metadata.review, 'current')
  assert.deepEqual(after.get(late).metadata.context, [{ event_id: question, revision_id: editId }])

  t.diagnostic(after.get(yes).time + ' Sam · ' + after.get(yes).text)
  t.diagnostic(after.get(early).time + ' Jordan · ' + after.get(early).text)
  t.diagnostic(updated.editedAt + ' Alice edited · ' + updated.text)
  t.diagnostic(after.get(late).time + ' Riley · ' + after.get(late).text)
  t.diagnostic('Both servers · 7 earlier replies need review, Riley’s post-edit reply is current.')
  t.diagnostic('Private notices · Sam and Jordan each received one. Only Sam subscribed to push.')

  const single = reconfirmationFor(await view(sam), [yes])
  await send(jordan, single, RECONFIRM, 409)
  const first = await send(sam, single, RECONFIRM)
  assert.equal(await toOne(), 1)
  const once = await converged()
  assert.equal(once.get(yes).metadata.reconfirmationId, first)
  assert.equal(once.get(yes).metadata.review, 'reconfirmed')
  assert.ok(Date.parse(once.get(yes).reconfirmation.time) > Date.parse(updated.editedAt))
  assert.equal(once.get(others[0]).metadata.review, 'needs_review')
  const bulk = await send(sam, reconfirmationFor(await view(sam), others), RECONFIRM)
  assert.equal(await toOne(), 1)
  const reviewed = await converged()
  for (const id of others) {
    assert.equal(reviewed.get(id).metadata.review, 'reconfirmed')
    assert.equal(reviewed.get(id).metadata.reconfirmationId, bulk)
  }
  assert.equal(reviewed.get(early).metadata.review, 'needs_review')
  assert.equal(reviewed.get(late).metadata.review, 'current')

  t.diagnostic(once.get(yes).reconfirmation.time + ' Sam reconfirmed · ' + once.get(yes).text)
  t.diagnostic(
    reviewed.get(others[0]).reconfirmation.time + ' Sam reconfirmed five more with one event.',
  )

  // Withdrawing the first confirmation must not withdraw the later batch.
  await sam.call(path + 'redact/' + encodeURIComponent(first) + '/withdraw', {})
  assert.equal(await toOne(), 1)
  const withdrawn = await converged()
  assert.equal(withdrawn.get(yes).metadata.review, 'needs_review')
  assert.equal(withdrawn.get(others[0]).metadata.review, 'reconfirmed')

  // Hold both queues. Sam confirms the wording on server two while Alice
  // changes it again on one. Reconnecting cannot imply consent to this edit.
  await edit(alice, question, 'Will you cover my shift tomorrow?')
  await send(sam, single, RECONFIRM)
  assert.equal((await view(sam)).find((row) => row.id === yes).metadata.review, 'reconfirmed')
  assert.equal(await toTwo(), 1)
  assert.equal(await toOne(), 1)
  const healed = await converged()
  for (const id of [yes, ...others, early, late])
    assert.equal(healed.get(id).metadata.review, 'needs_review')
  await send(sam, single, RECONFIRM, 409)
  const fresh = await send(sam, reconfirmationFor(await view(sam), [yes, ...others]), RECONFIRM)
  assert.equal(await toOne(), 1)
  const final = await converged()
  for (const id of [yes, ...others]) assert.equal(final.get(id).metadata.reconfirmationId, fresh)
  assert.equal(final.get(late).metadata.review, 'needs_review')
  t.diagnostic(
    'After the partition · the old confirmation no longer applied. Sam reconfirmed all six replies.',
  )

  // The room creator removes the premise while its author, on a disconnected
  // server, edits it. The next message depends on that edit in the event graph.
  const removed = 'Meet at the south entrance?'
  const hidden = 'Meet at the north entrance?'
  const target = await send(sam, { ...text(removed), [CONTEXT]: [] })
  assert.equal(await toOne(), 1)
  const answer = await reply(jordan, 'I will be there.', target)
  assert.equal(await toTwo(), 1)
  await edit(sam, target, hidden)
  const lostContext = reconfirmationFor(await view(sam), [answer])
  await alice.call(path + 'redact/' + encodeURIComponent(target) + '/remove', {})
  const freshBody = 'Is the cafeteria open?'
  const next = await send(sam, { ...text(freshBody), [CONTEXT]: [] })
  assert.equal(await toOne(), 2)
  assert.equal(await toTwo(), 1)
  assert.equal(await toOne(), 0)
  assert.equal(await toTwo(), 0)
  const redacted = await converged()
  assert.ok(!redacted.has(target))
  const panel = [...redacted.values()]
  for (const body of [removed, hidden]) assert.ok(!JSON.stringify(panel).includes(body))
  assert.equal(redacted.get(next).text, freshBody)
  assert.equal(redacted.get(answer).metadata.review, 'context_unknown')
  assert.throws(() => reconfirmationFor(panel, [answer]), /no context/)
  await send(jordan, lostContext, RECONFIRM, 409)
  t.diagnostic(
    'Concurrent redaction · both SuperChat views hide the premise and its edit. The next message arrived.',
  )
})

test('repair acknowledged history after a stale database restore, without a resend', async (t) => {
  const { one, two, restart } = await pair(t, true)
  const alice = await participant(one, 'alice')
  const sam = await participant(two, 'sam')
  const state = await two.chat.federation.rooms.join(
    await one.chat.federation.rooms.create(alice.id, [sam.id]),
    sam.id,
  )
  const room = await one.chat.federation.rooms.install(state)
  await two.chat.federation.rooms.install(state)
  const path = 'rooms/' + encodeURIComponent(room) + '/'
  const send = async (user, body) =>
    (await user.call(path + 'send/m.room.message/' + randomUUID(), { msgtype: 'm.text', ...body }))
      .event_id
  const flush = () => one.chat.federation.flush(two.serverName)
  const recover = () => two.chat.federation.rooms.repair(room, one.serverName)
  const events = async () => (await sam.sync()).rooms.join[room].timeline.events
  const question = await send(alice, { body: 'Coffee?' })
  assert.equal(await flush(), 1)
  const yes = await send(sam, {
    body: 'Yes',
    [CONTEXT]: [{ event_id: question, revision_id: question }],
  })
  assert.equal(await two.chat.federation.flush(one.serverName), 1)
  // Only this test's disposable collection is ever rewound. Preserve the
  // current compare-and-swap version as a real snapshot restore must do.
  const db = () => createDocumentStorage(two.db.db().collection(two.collection))
  const key = two.serverName + '/rooms'
  async function checkpoint() {
    const saved = await db().read(key)
    return async () => {
      const current = await db().read(key)
      assert.equal(await db().compareAndSwap(key, current.version, saved.data), true)
      assert.equal(await one.chat.federation.pending(), 0)
    }
  }
  const rewind = await checkpoint()
  const before = await sam.sync()
  const revised = await send(alice, {
    body: '* Cover my shift?',
    'm.new_content': { msgtype: 'm.text', body: 'Cover my shift?' },
    'm.relates_to': { rel_type: 'm.replace', event_id: question },
  })
  assert.equal(await flush(), 1)
  await rewind()
  await restart()
  assert.equal(await flush(), 0)
  assert.ok(!(await events()).some((e) => e.event_id === revised))
  assert.deepEqual((await Promise.all([recover(), recover()])).sort(), [0, 1])
  assert.equal(await recover(), 0)
  const delta = await sam.sync(before.next_batch)
  assert.deepEqual(
    delta.rooms.join[room].timeline.events.map((e) => e.event_id),
    [revised],
  )
  assert.deepEqual(
    delta.account_data.events.map((e) => e.content.edit_id),
    [revised],
  )
  assert.equal(
    projectTimeline(room, await events()).find((r) => r.id === yes).metadata.review,
    'needs_review',
  )
  assert.equal(await two.chat.deliverPending(), 1)
  assert.equal(await two.chat.deliverPending(), 0)
  t.diagnostic(
    'After both hosts restarted with empty queues, two repair workers recovered one missing edit, one notice and one push.',
  )
  const rewindAgain = await checkpoint()
  const lost = await send(alice, { body: 'Please do not retain this' })
  await alice.call(path + 'redact/' + encodeURIComponent(lost) + '/withdraw', {})
  assert.equal(await flush(), 2)
  await rewindAgain()
  const next = await send(alice, { body: 'New topic', [CONTEXT]: [] })
  assert.equal(await flush(), 1)
  const after = await events()
  assert.equal(after.at(-1).event_id, next)
  assert.deepEqual(after.find((e) => e.event_id === lost).content, {})
  assert.ok(!JSON.stringify(after).includes('Please do not retain this'))
  assert.equal(await recover(), 0)
  t.diagnostic(
    'A later transaction recovered a missing predecessor and its redaction, with no deleted text restored.',
  )
})
