import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import {
  createMatrixServer,
  createMemoryStorage,
  federationPublicKey,
  MatrixError,
} from '../dist/index.js'
import { authorization } from '../dist/federation/signing.js'

const signer = () => ({
  keyId: 'ed25519:test',
  privateKey: generateKeyPairSync('ed25519').privateKey,
})
const destination = 'one.test'
const partner = 'two.test'
const other = 'three.test'
const root = '/_matrix/federation/'
const query = root + 'v1/query/profile?user_id=%40sam%3Aone.test'
const local = signer()
const peers = new Map([
  [partner, signer()],
  [other, signer()],
])
function host(
  limits,
  storage = createMemoryStorage(),
  profile = () => ({ displayname: 'Sam' }),
  allowHistory,
) {
  return createMatrixServer({
    serverName: destination,
    identity: { authenticate: (id) => ({ id }), isActive: () => true },
    storage,
    federation: {
      signer: local,
      peers: Array.from(peers, ([serverName, key]) => ({
        serverName,
        keyId: key.keyId,
        publicKey: federationPublicKey(key),
      })),
      limits,
      profile,
      allowHistory,
      rooms: true,
      dynamicMembership: true,
    },
  })
}
function request(chat, origin = partner, uri = query, content, key = peers.get(origin)) {
  const method = content ? 'PUT' : 'GET'
  const headers = {
    authorization: authorization({ origin, destination, method, uri, content }, key),
  }
  return chat.handle(
    new Request('https://' + destination + uri, {
      method,
      headers,
      body: JSON.stringify(content),
    }),
  )
}

test('federation budgets reject invalid settings at startup', () => {
  for (const limits of [
    false,
    [],
    null,
    { perMinute: 1 },
    { concurrency: 0 },
    { requestsPerMinute: -1 },
    { requestsPerMinute: Infinity },
    { concurrency: 1.5 },
    { allow: true },
  ])
    assert.throws(() => host(limits), /Invalid federation limits/)
})

test('only verified signatures debit the origin budget and a new request needs a full credit', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const calls = []
  const chat = host({
    requestsPerMinute: 2,
    allow: (...args) => {
      calls.push(args)
      return true
    },
  })
  assert.equal((await request(chat, partner, query, undefined, peers.get(other))).status, 401)
  assert.equal((await request(chat)).status, 200)
  assert.equal((await request(chat)).status, 200)
  now = 29999
  const blocked = await request(chat)
  assert.equal(blocked.status, 429)
  assert.equal((await blocked.json()).errcode, 'M_LIMIT_EXCEEDED')
  assert.equal((await request(chat, other)).status, 200)
  now = 30001
  assert.equal((await request(chat)).status, 200)
  assert.equal((await request(chat)).status, 429)
  assert.deepEqual(
    calls,
    [partner, partner, other, partner].map((origin) => [origin, 'profile']),
  )
})

test('key and version routes share one public budget independent from verified peers', async () => {
  const chat = host({ requestsPerMinute: 1 })
  const get = (path) => chat.handle(new Request('https://' + destination + path))
  assert.equal((await get('/_matrix/key/v2/server')).status, 200)
  assert.equal((await get(root + 'v1/version')).status, 429)
  assert.equal((await request(chat)).status, 200)
  assert.equal((await get('/_matrix/client/versions')).status, 200)
})

test('a stalled peer does not occupy another peer’s slots and failures release capacity', async () => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  let first = true
  const chat = host({ concurrency: 1 }, undefined, async (_, origin) => {
    if (origin === partner && first) {
      first = false
      started.resolve()
      await pending.promise
    }
    return { displayname: 'Sam' }
  })
  const active = request(chat)
  await started.promise
  assert.equal((await request(chat)).status, 429)
  assert.equal((await request(chat, other)).status, 200)
  pending.reject(Error('Unavailable'))
  assert.equal((await active).status, 403)
  assert.equal((await request(chat)).status, 200)
})

test('shared quotas fail closed before database access on all signed routes', async () => {
  const storage = createMemoryStorage()
  const calls = []
  const limits = {
    allow: async (...args) => {
      calls.push(args)
      return 'yes'
    },
  }
  const one = host(limits, storage)
  const two = host(limits, storage)
  for (const [path, body] of [
    ['v1/query/profile?user_id=%40sam%3Aone.test'],
    ['v1/send/first', { origin: other }],
    ['v1/backfill/!room'],
    ['v1/timestamp_to_event/!room'],
    ['v1/make_join/!room/@sam'],
    ['v1/make_leave/!room/@sam'],
    ['v2/invite/!room/$event', {}],
    ['v2/send_join/!room/$event', {}],
    ['v2/send_leave/!room/$event', {}],
  ])
    assert.equal((await request(body ? two : one, partner, root + path, body)).status, 429)
  assert.deepEqual(
    calls,
    ['profile', 'transaction', 'history', 'history', ...Array(5).fill('membership')].map(
      (operation) => [partner, operation],
    ),
  )
  const outage = host(
    {
      allow: async () => {
        throw new MatrixError(400, 'secret', 'sensitive host error')
      },
    },
    storage,
  )
  const res = await request(outage)
  assert.equal(res.status, 503)
  assert.doesNotMatch(await res.text(), /secret|sensitive/)
  assert.equal(await storage.read(destination + '/federation/identity'), undefined)
})

test('host policy errors cannot disclose details or authorize history through join', async () => {
  assert.throws(() => host(undefined, undefined, undefined, false), /access policy/)
  const fail = () => {
    throw new MatrixError(400, 'private', 'policy secret')
  }
  const chat = host(undefined, undefined, fail, fail)
  for (const response of [
    await request(chat),
    await request(chat, partner, root + 'v1/backfill/!room'),
    await request(chat, partner, root + 'v2/send_join/!room/$event', {}),
  ]) {
    assert.equal(response.status, 403)
    assert.doesNotMatch(await response.text(), /private|secret/)
  }
})

test('oversized federation metadata is rejected before host hooks or body processing', async () => {
  let count = 0
  const chat = host({
    allow: () => {
      count++
      return true
    },
  })
  assert.equal((await request(chat, partner, query + '&q=' + 'x'.repeat(8192))).status, 413)
  const oversized = new Request('https://' + destination + root + 'v1/send/large', {
    method: 'PUT',
    headers: { authorization: 'x'.repeat(4097) },
    body: 'not JSON',
  })
  assert.equal((await chat.handle(oversized)).status, 413)
  assert.equal(oversized.bodyUsed, false)
  assert.equal(count, 0)
})

test('a host can enforce a common per-peer budget across independent workers', async () => {
  const spent = new Set()
  const limits = {
    allow(origin) {
      if (spent.has(origin)) return false
      spent.add(origin)
      return true
    },
  }
  const storage = createMemoryStorage()
  const workers = [host(limits, storage), host(limits, storage)]
  const results = await Promise.all(workers.map((worker) => request(worker)))
  assert.deepEqual(results.map((response) => response.status).sort(), [200, 429])
  assert.equal((await request(workers[1], other)).status, 200)
})
