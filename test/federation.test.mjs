import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:net'
import { once } from 'node:events'
import test from 'node:test'
import Fastify from 'fastify'
import { createMatrixServer, createMemoryStorage, federationPublicKey } from '../dist/index.js'
import { authorization, verifyServerKeys } from '../dist/federation/signing.js'

const signer = () => ({
  keyId: 'ed25519:test',
  privateKey: generateKeyPairSync('ed25519').privateKey,
})
const here = 'one.test'
const there = 'two.test'
const type = 'org.mieweb.test'
const local = signer()
const remote = signer()
const peer = { serverName: there, keyId: remote.keyId, publicKey: federationPublicKey(remote) }
const config = { signer: local, peers: [peer], deviceTypes: [type] }
const client = '/_matrix/client/v3/'
const keys = '/_matrix/key/v2/server'
const query = '/_matrix/federation/v1/query/profile?user_id=%40sam%3Aone.test'
const send = '/_matrix/federation/v1/send/'
const identity = { authenticate: (id) => ({ id }), isActive: (id) => id === 'sam' }
function make(storage = createMemoryStorage(), federation = config) {
  return createMatrixServer({ serverName: here, identity, storage, federation })
}
async function call(chat, uri, token, body, code = 200) {
  const res = await chat.handle(
    new Request('https://' + here + uri, {
      method: body ? 'PUT' : 'GET',
      headers: { authorization: token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  assert.equal(res.status, code, uri)
  return res.json()
}
function signed(chat, uri, body, code = 200, override = {}) {
  const header = authorization(
    {
      origin: there,
      destination: here,
      method: body ? 'PUT' : 'GET',
      uri,
      content: body,
      ...override,
    },
    remote,
  )
  return call(chat, uri, header, body, code)
}
function transaction(target, id) {
  return {
    origin: there,
    origin_server_ts: Date.now(),
    pdus: [],
    edus: [
      {
        edu_type: 'm.direct_to_device',
        content: {
          message_id: id,
          sender: '@alex:' + there,
          type,
          messages: { [target.user_id]: { [target.device_id]: { body: id } } },
        },
      },
    ],
  }
}
const sync = (chat, session, after, code) =>
  call(
    chat,
    client + 'sync' + (after ? '?since=' + after : ''),
    'Bearer ' + session.access_token,
    undefined,
    code,
  )
const deviceMessage = (content) => ({ messages: { ['@alex:' + there]: { PHONE: content } } })

test('native federation is opt-in and rejects unusable peers and unexpected signing identities', async (t) => {
  const disabled = make(undefined, false)
  const app = Fastify()
  t.after(() => app.close())
  await app.register(disabled.fastify())
  assert.equal(disabled.federation, undefined)
  for (const route of [keys, query]) assert.equal((await app.inject(route)).statusCode, 404)
  for (const bad of [
    true,
    null,
    {},
    { ...config, peers: [] },
    { ...config, peers: [], rooms: true },
    { ...config, peers: [], dynamicMembership: true },
    { ...config, peers: [peer, peer] },
    { ...config, deviceTypes: ['m.room.message'] },
  ])
    assert.throws(() => make(undefined, bad))
  for (const change of [
    { baseUrl: 'http://127.0.0.1' },
    { baseUrl: 'https://user@one.test' },
    { baseUrl: 'https://one.test/path' },
    { serverName: here },
    { publicKey: 'bad' },
    { verifyOnly: 'true' },
  ])
    assert.throws(() => make(undefined, { ...config, peers: [{ ...peer, ...change }] }))
  const store = createMemoryStorage()
  const first = make(store)
  const published = await call(first, keys, '')
  assert.ok(verifyServerKeys(published, here, local.keyId, federationPublicKey(local), Date.now()))
  await make(store).federation.ready()
  const changed = make(store, { ...config, signer: signer() })
  await assert.rejects(changed.federation.ready(), /identity mismatch/)
  await call(changed, keys, '', undefined, 500)
  const { access_token } = await first.exchange('sam')
  await call(
    changed,
    client + 'sendToDevice/' + type + '/one',
    'Bearer ' + access_token,
    deviceMessage({ body: 'no' }),
    500,
  )
  assert.equal(await first.federation.flush(there), 0)
  await assert.rejects(first.federation.queryProfile('@alice:unknown.test'), { status: 403 })
})

test('a new dynamic room can record local history without authorizing any network peer', async () => {
  const chat = make(undefined, { signer: local, peers: [], rooms: true, dynamicMembership: true })
  const sam = await chat.exchange('sam')
  const room = await chat.federation.rooms.membership.create(sam.user_id)
  await call(
    chat,
    client + 'rooms/' + encodeURIComponent(room) + '/send/m.room.message/first',
    'Bearer ' + sam.access_token,
    { msgtype: 'm.text', body: 'Before inviting anyone' },
  )
  assert.equal(await chat.federation.pending(), 0)
  await signed(chat, query, undefined, 401)
  await assert.rejects(chat.federation.queryProfile('@alex:' + there), { status: 403 })
})

test('a historical signing key cannot authenticate requests or receive live traffic', async (t) => {
  let connections = 0
  const listener = createServer((socket) => {
    connections++
    socket.destroy()
  })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  t.after(() => listener.close())
  const retired = {
    ...peer,
    verifyOnly: true,
    address: '127.0.0.1',
    baseUrl: 'https://127.0.0.1:' + listener.address().port,
  }
  const chat = make(undefined, {
    ...config,
    peers: [retired],
    rooms: true,
    dynamicMembership: true,
    profile: () => ({ displayname: 'Sam' }),
  })
  const sam = await chat.exchange('sam')
  await signed(chat, query, undefined, 401)
  await signed(chat, send + 'retired', transaction(sam, 'retired'), 401)
  assert.deepEqual((await sync(chat, sam)).to_device.events, [])
  const api = chat.federation
  const room = await api.rooms.membership.create(sam.user_id)
  const target = '@alex:' + there
  await assert.rejects(api.verifyPeer(there), { status: 403 })
  await assert.rejects(api.queryProfile(target), { status: 403 })
  await assert.rejects(api.rooms.membership.invite(room, sam.user_id, target), { status: 403 })
  await call(
    chat,
    client + 'sendToDevice/' + type + '/retired',
    'Bearer ' + sam.access_token,
    deviceMessage({ body: 'private' }),
    403,
  )
  await assert.rejects(api.flush(there), { status: 403 })
  assert.equal(await api.pending(), 0)
  assert.equal(connections, 0)
})

test('only the authenticated peer sees fields explicitly shared by the host', async () => {
  const hidden = make()
  await signed(hidden, query, undefined, 403)
  const chat = make(undefined, {
    ...config,
    profile: (id, origin) => {
      assert.equal(id, 'sam')
      assert.equal(origin, there)
      return { displayname: 'Sam', avatar_url: 'mxc://one.test/avatar', privateNotes: 'secret' }
    },
  })
  await call(chat, query, '', undefined, 401)
  for (const change of [
    { origin: 'untrusted.test' },
    { destination: 'unknown.test' },
    { uri: query + '&field=displayname' },
  ])
    await signed(chat, query, undefined, 401, change)
  assert.deepEqual(await signed(chat, query + '&field=displayname'), { displayname: 'Sam' })
  assert.deepEqual(await signed(chat, query), {
    displayname: 'Sam',
    avatar_url: 'mxc://one.test/avatar',
  })
  await signed(chat, query.replace('sam', 'inactive'), undefined, 403)
  await signed(chat, query.replace(here, there), undefined, 403)
  await chat.revokeUser('sam', { retire: true })
  await signed(chat, query, undefined, 403)
})

test('no room event, forged sender, wildcard, unauthorized device type or altered content is accepted', async () => {
  const chat = make()
  const phone = await chat.exchange('sam')
  const path = send + 'one'
  const original = transaction(phone, 'hello')
  await signed(chat, path, original, 401, { content: transaction(phone, 'changed') })
  await signed(chat, path, { ...original, origin: 'another.test' }, 403)
  await signed(chat, path, { ...original, pdus: [{ type: 'm.room.message' }] }, 400)
  await signed(chat, path, { ...original, edus: [...original.edus, ...original.edus] }, 400)
  for (const change of [
    { type: 'm.room.encrypted' },
    { sender: '@fake:' + here },
    { messages: deviceMessage({}).messages },
  ]) {
    const bad = structuredClone(original)
    Object.assign(bad.edus[0].content, change)
    await signed(chat, path, bad, 403)
  }
  await signed(chat, path, transaction({ ...phone, device_id: '*' }, 'wildcard'), 400)
  assert.deepEqual((await sync(chat, phone)).to_device.events, [])
  await signed(chat, '/_matrix/federation/v1/state/!a:one.test', undefined, 404)
})

test('one device cannot acknowledge another device’s unseen batch, even with a valid sync cursor', async () => {
  const store = createMemoryStorage()
  const chat = make(store)
  const phone = await chat.exchange('sam')
  const desktop = await chat.exchange('sam')
  const deliver = async (to, id) => signed(chat, send + id, transaction(to, id))
  const initial = await sync(chat, phone)
  await deliver(phone, 'first')
  await deliver(desktop, 'second')
  const other = await sync(chat, desktop)
  assert.equal(other.to_device.events[0].content.body, 'second')
  await sync(chat, phone, other.next_batch, 400)
  await sync(chat, phone, 's0~1', 400)
  const first = await sync(chat, phone, initial.next_batch)
  assert.deepEqual(first.to_device.events, [
    { type, sender: '@alex:' + there, content: { body: 'first' } },
  ])
  assert.equal((await sync(chat, phone, initial.next_batch)).next_batch, first.next_batch)
  await signed(chat, send + 'retry', transaction(phone, 'first'))
  await deliver(phone, 'third')
  const resumed = make(store)
  const last = await sync(resumed, phone, first.next_batch)
  assert.deepEqual(
    last.to_device.events.map((e) => e.content.body),
    ['third'],
  )
  assert.deepEqual(await sync(resumed, phone, first.next_batch), last)
  assert.deepEqual((await sync(resumed, phone, last.next_batch)).to_device.events, [])
  assert.equal((await sync(resumed, desktop)).to_device.events.length, 1)
})

test('retiring a recipient cannot stall retries or disclose device or account status', async () => {
  const chat = make()
  const phone = await chat.exchange('sam')
  const request = transaction(phone, 'test')
  assert.deepEqual(await signed(chat, send + '1', request), { pdus: {} })
  await chat.revokeUser('sam', { retire: true })
  assert.deepEqual(await signed(chat, send + '1', request), { pdus: {} })
  assert.deepEqual(await signed(chat, send + '2', transaction(phone, 'another')), { pdus: {} })
  await sync(chat, phone, undefined, 401)
  await assert.rejects(chat.exchange('sam'), { status: 401 })
})

test('reject unsignable content before queuing and keep a withdrawn type off the wire', async () => {
  const store = createMemoryStorage()
  const chat = make(store)
  const { access_token } = await chat.exchange('sam')
  const url = client + 'sendToDevice/' + type + '/txn'
  const put = (content, code) =>
    call(chat, url, 'Bearer ' + access_token, deviceMessage(content), code)
  for (const n of [0.2, Number.MAX_SAFE_INTEGER + 1, '\ud800']) await put({ n }, 400)
  assert.equal(await chat.federation.flush(there), 0)
  await put({ body: 'Valid' }, 200)
  const blocked = make(store, { ...config, deviceTypes: [] })
  await assert.rejects(blocked.federation.flush(there), { status: 403 })
})

test('enabling native endpoints leaves existing room IDs, local history and m.federate unchanged', async () => {
  const store = createMemoryStorage()
  const offline = make(store, false)
  const session = await offline.exchange('sam')
  const auth = 'Bearer ' + session.access_token
  const response = await offline.handle(
    new Request('https://' + here + client + 'createRoom', {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: '{}',
    }),
  )
  assert.equal(response.status, 200)
  const { room_id } = await response.json()
  const room = client + 'rooms/' + encodeURIComponent(room_id)
  const { event_id } = await call(offline, room + '/send/m.room.message/t1', auth, {
    msgtype: 'm.text',
    body: 'Local only',
  })
  const enabled = make(store)
  await enabled.federation.ready()
  const state = await call(enabled, room + '/state/m.room.create', auth)
  assert.equal(state['m.federate'], false)
  const event = await call(enabled, room + '/event/' + encodeURIComponent(event_id), auth)
  assert.equal(event.content.body, 'Local only')
  for (const path of [
    'event/' + event_id,
    'state/' + room_id,
    'make_join/' + room_id + '/@alex:' + there,
  ])
    await signed(enabled, '/_matrix/federation/v1/' + path, undefined, 404)
  assert.equal(await enabled.federation.flush(there), 0)
})
