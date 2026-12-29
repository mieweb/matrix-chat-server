import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { records } from '../cli/links.mjs'
import { createPairing } from '../cli/pair.mjs'
import { retired } from '../cli/peer-network.mjs'
import { createMemoryStorage } from '../dist/storage.js'
import { listen } from '../cli/http.mjs'
import { credentials } from '../cli/network.mjs'
import { pairingCodes } from '../cli/peer-code.mjs'
import { isRoster, readRoster, serveRoster } from '../cli/roster.mjs'
import { authorization, publicKey, serverKeys, signature } from '../dist/federation/signing.js'
import { serverKeyPath } from '../dist/federation/transport.js'
import { folder } from './launcher.mjs'

const address = '127.0.0.1'
const roomId = '!' + 'r'.repeat(24) + ':host.localhost'
const newSigner = () => ({
  keyId: 'ed25519:chat',
  privateKey: generateKeyPairSync('ed25519').privateKey,
})

async function setup(t) {
  const { tls } = credentials(folder(t), { address })
  const host = { serverName: 'host.localhost', signer: newSigner() }
  const service = await listen(
    0,
    async (request, url) => {
      if (url.pathname === serverKeyPath)
        return Response.json(serverKeys(host.serverName, host.signer, Date.now() + 60000))
      const result = await serveRoster(request, host)
      if (!host.rewrite || !result.ok) return result
      return Response.json(host.rewrite(await result.json()))
    },
    address,
    tls,
  )
  t.after(service.close)
  function profile(name, endpoint, signer = newSigner()) {
    const serverName = name + '.localhost'
    const codes = pairingCodes({ serverName, endpoint, signer, tlsCert: tls.cert })
    return { serverName, signer, codes, actor: codes.local('@' + name + ':' + serverName, name) }
  }
  const owner = profile('host', service.origin, host.signer).actor
  const guest = profile('guest', 'https://127.0.0.1:8001')
  const other = profile('other', 'https://127.0.0.1:8002').actor
  const { serverName, userId, key, name } = profile('former', 'https://127.0.0.1:8003').actor
  const former = { serverName, userId, key, name, retired: true }
  host.lookup = (name) => (name === guest.serverName ? guest.actor : undefined)
  host.roster = async (id, origin) =>
    id === roomId && origin === guest.serverName ? [other, former] : undefined
  return {
    host,
    guest,
    owner,
    other,
    former,
    tlsCert: tls.cert,
    read: () => readRoster({ ...guest, owner, roomId }),
  }
}

test('a signed roster gives a member the other servers for only its approved room', async (t) => {
  const { host, guest, owner, other, former, read } = await setup(t)
  assert.deepEqual(await read(), [other, former])
  const second = { ...other, userId: '@second:other.localhost', name: '二' }
  host.roster = async () => [other, second, former]
  assert.deepEqual(await read(), [other, second, former])
  host.roster = async () => []
  assert.deepEqual(await read(), [])
  host.roster = async () => undefined
  await assert.rejects(read(), /Unable to verify/)
  await assert.rejects(
    readRoster({ ...guest, owner, roomId: roomId.replace('host.localhost', 'other.localhost') }),
    /Unable to verify/,
  )
})

test('unauthenticated, stale, replayed, and noncanonical requests disclose no room information', async (t) => {
  const { host, guest, owner } = await setup(t)
  const uri = (id = roomId, ts = Date.now()) =>
    '/_mxchat/v1/roster/' +
    encodeURIComponent(id) +
    '?nonce=' +
    randomBytes(24).toString('base64url') +
    '&ts=' +
    ts
  const sign = (uri, signer = guest.signer, origin = guest.serverName) =>
    authorization({ origin, destination: host.serverName, method: 'GET', uri }, signer)
  function request(path, auth = sign(path), method = 'GET') {
    return new Request(owner.endpoint + path, { headers: { authorization: auth }, method })
  }
  const path = uri()
  const invalid = uri()
  assert.ok(isRoster(new URL(owner.endpoint + path).pathname))
  assert.equal((await serveRoster(request(path), host)).status, 200)
  for (const req of [
    request(path),
    request(uri(), ''),
    request(uri(), sign(uri())),
    request(invalid, sign(invalid, newSigner())),
    request(invalid, sign(invalid, { ...guest.signer, keyId: 'ed25519:other' })),
    request(invalid, sign(invalid, guest.signer, 'unknown.localhost')),
    request(uri(undefined, Date.now() - 120000)),
    request(uri(undefined, Date.now() + 120000)),
    request(uri() + '&extra=1'),
    request(uri().replace('%3A', ':')),
    request(uri().replace('nonce=', 'nonce=a&nonce=')),
    request(uri(), '', 'POST'),
    request(uri(roomId.replace('host.localhost', 'guest.localhost'))),
    request(uri(roomId.replace('!r', '!b'))),
  ]) {
    const denied = await serveRoster(req, host)
    assert.equal(denied.status, 404)
    assert.equal(await denied.text(), '')
  }
})

test('only authorized requests consume the authenticated origin’s replay budget', async (t) => {
  const { host, owner, guest } = await setup(t)
  const other = { serverName: 'second.localhost', signer: newSigner() }
  const actors = new Map(
    [guest, other].map(({ serverName, signer }) => [
      serverName,
      { serverName, key: publicKey(signer) },
    ]),
  )
  host.lookup = (name) => actors.get(name)
  const uri =
    '/_mxchat/v1/roster/' +
    encodeURIComponent(roomId) +
    '?nonce=' +
    randomBytes(24).toString('base64url') +
    '&ts=' +
    Date.now()
  const ask = async ({ serverName: origin, signer }) => {
    const auth = authorization({ origin, destination: host.serverName, method: 'GET', uri }, signer)
    const request = new Request(owner.endpoint + uri, { headers: { authorization: auth } })
    return (await serveRoster(request, host)).status
  }
  host.roster = async () => undefined
  assert.equal(await ask(guest), 404)
  host.roster = async () => []
  assert.equal(await ask(guest), 200)
  assert.equal(await ask(guest), 404)
  assert.equal(await ask(other), 200)
  assert.equal(await ask(other), 404)
})

test('even a signed response cannot substitute a prior challenge, a different room, or conflicting pins', async (t) => {
  const { host, guest, owner, other, former, read } = await setup(t)
  const signed = (body) => ({ body, signature: signature(body, host.signer) })
  let prior
  host.rewrite = (response) => (prior ??= response)
  await read()
  await assert.rejects(read(), /Unable to verify/)
  host.rewrite = (response) => ({ ...response, body: { ...response.body, actors: [] } })
  await assert.rejects(read(), /Unable to verify/)
  for (const changes of [
    { roomId: roomId.replace('!r', '!b') },
    { recipient: other.serverName },
    { version: 'unexpected' },
  ]) {
    host.rewrite = ({ body }) => signed({ ...body, ...changes })
    await assert.rejects(read(), /Unable to verify/)
  }
  const second = { ...other, userId: '@second:other.localhost' }
  for (const actors of [
    [other, other],
    [guest.actor],
    [owner],
    [{ ...other, userId: owner.userId }],
    [{ ...other, name: 'bad\nname' }],
    [{ ...former, name: 'a\u202eb' }],
    [{ ...other, endpoint: 'https://192.168.1.4' }],
    [{ ...other, certificate: 'invalid' }],
    [{ ...other, key: guest.actor.key }],
    [{ ...other, endpoint: guest.actor.endpoint }],
    [{ ...other, key: owner.key }],
    [{ ...other, endpoint: owner.endpoint }],
    [other, { ...second, certificate: 'invalid' }],
    [
      other,
      {
        ...second,
        serverName: 'second.localhost',
        userId: '@second:second.localhost',
        key: former.key,
      },
    ],
    [{ ...former, key: 'invalid' }],
    [{ ...former, endpoint: other.endpoint }],
    [other, { ...former, key: other.key }],
    [other, { ...second, key: former.key }],
    [other, { ...second, endpoint: 'https://127.0.0.1:8004' }],
    [{ ...other, clientToken: 'secret' }],
  ]) {
    host.rewrite = ({ body }) => signed({ ...body, actors })
    await assert.rejects(read(), /Unable to verify/)
  }
  host.rewrite = undefined
  host.roster = async () => [{ ...other, privateKey: 'secret' }]
  await assert.rejects(read(), /Unable to verify/)
  host.roster = async () => [other]
  host.rewrite = ({ body }) => signed({ ...body, padding: 'x'.repeat(65536) })
  await assert.rejects(read(), /Unable to verify/)
})

// Hold real, signed HTTPS roster responses while observing the launcher's
// delivery schedule independently of Matrix history and transaction traffic.
async function joinedRooms(t, count, autoRetry = false) {
  const { host, guest, owner, other, tlsCert } = await setup(t)
  const db = new DatabaseSync(':memory:')
  const links = records(db)
  for (let i = 0; i < count; i++) {
    links.save({
      roomId: '!' + String(i).padStart(24, '0') + ':' + owner.serverName,
      roomName: 'Room ' + i,
      fingerprint: String(i),
      local: guest.actor,
      remote: owner,
      role: 'guest',
      introductions: true,
      joined: true,
      trusted: true,
      contacts: [other],
    })
  }
  const room = {
    graph: { destinations: [owner.serverName, other.serverName] },
    events: [owner, guest.actor, other].map((actor) => ({
      type: 'm.room.member',
      state_key: actor.userId,
      content: { membership: 'join' },
    })),
  }
  const sent = []
  // OpenSSL uses the wall clock. Freeze time only after it issues the certificate.
  if (autoRetry) t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const pairing = await createPairing({
    db,
    storage: { ...createMemoryStorage(), readRoom: async () => room },
    serverName: guest.serverName,
    signingKey: guest.signer.privateKey,
    endpoint: guest.actor.endpoint,
    tlsCert,
    autoRetry,
    onRoom() {},
    makeServer: () => ({
      handle: async () => new Response(null, { status: 204 }),
      federation: {
        ready: async () => {},
        pending: async () => 1,
        flush: async (name) => sent.push(name),
        rooms: { repair: async () => {} },
      },
    }),
  })
  t.after(async () => {
    await pairing.close()
    db.close()
  })
  return { host, owner, other, links, room, pairing, sent }
}

test('a delayed PUT cannot reach Matrix through pins retired while reading its body', async (t) => {
  const { host, other, links, pairing } = await joinedRooms(t, 1)
  const [{ roomId, local }] = links.load()
  const body = JSON.stringify({
    origin: other.serverName,
    pdus: [{ room_id: roomId, sender: other.userId }],
  })
  const send = (body) =>
    pairing.handle(
      new Request(local.endpoint + '/_matrix/federation/v1/send/test', {
        method: 'PUT',
        body,
        duplex: 'half',
      }),
    )
  assert.equal((await send(body)).status, 204)
  const stream = new TransformStream()
  const writer = stream.writable.getWriter()
  const delayed = send(stream.readable)
  await writer.write(Buffer.from(body))
  host.roster = async () => [retired(other)]
  await pairing.command('retry')
  await t.waitFor(() => assert.ok(links.load()[0].contacts[0].retired))
  await writer.close()
  assert.equal((await delayed).status, 404)
  assert.equal((await send(body)).status, 404)
})

test(
  'four slow rosters leave healthy traffic, local commands and shutdown available',
  { timeout: 5000 },
  async (t) => {
    const { host, owner, other, links, pairing, sent } = await joinedRooms(t, 4)
    const release = Promise.withResolvers()
    const requests = []
    const hold = async (id) => {
      requests.push(id)
      await release.promise
      return [other]
    }
    host.roster = hold
    try {
      await pairing.command('retry')
      await t.waitFor(() => assert.equal(requests.length, 4))
      assert.equal(new Set(requests).size, 4)
      assert.ok(sent.includes(other.serverName))
      await pairing.command('retry')
      const { links: active } = await pairing.command('status')
      assert.equal(active.length, 4)
      await pairing.command('pause', { peer: owner.serverName })
      assert.equal(requests.length, 4)

      // A pause invalidates the old reads. All four signed replacements
      // after resume must commit without overwriting one another.
      host.roster = async () => [retired(other)]
      await pairing.command('resume', { peer: owner.serverName })
      const allRetired = () => links.load().every((link) => link.contacts[0].retired)
      await t.waitFor(() => assert.ok(allRetired()))

      // Close with four fresh requests still outstanding. Neither they
      // nor the superseded responses may write to the closed profile.
      host.roster = hold
      await pairing.command('retry')
      await t.waitFor(() => assert.equal(requests.length, 8))
      await pairing.close()
      let replies = 0
      host.rewrite = (reply) => {
        replies++
        return reply
      }
      release.resolve()
      await t.waitFor(() => assert.equal(replies, 8))
      assert.ok(allRetired())
    } finally {
      release.resolve()
    }
  },
)

test('automatic roster retries back off and a late list cannot reopen a kicked guest', async (t) => {
  const { host, other, room, links, pairing } = await joinedRooms(t, 1, true)
  let requests = 0
  host.roster = async () => {
    requests++
    return undefined
  }
  await pairing.command('retry')
  await t.waitFor(async () => assert.equal((await pairing.command('status')).state, 'blocked'))
  t.mock.timers.tick(5000)
  await pairing.command('status')
  assert.equal(requests, 1)
  const release = Promise.withResolvers()
  host.roster = async () => {
    requests++
    await release.promise
    return [other]
  }
  try {
    t.mock.timers.tick(5000)
    await t.waitFor(() => assert.equal(requests, 2))
    room.events.push({
      type: 'm.room.member',
      state_key: other.userId,
      content: { membership: 'leave' },
    })
    release.resolve()
    await t.waitFor(() => assert.ok(links.load()[0].contacts[0].retired))
    assert.equal((await pairing.command('status')).state, 'linked')
  } finally {
    release.resolve()
  }
})

test('a verified leave retires an introduction without another owner response', async (t) => {
  const { owner, other, room, links, pairing, sent } = await joinedRooms(t, 1)
  await pairing.command('pause', { peer: owner.serverName })
  room.events.push({
    type: 'm.room.member',
    state_key: other.userId,
    content: { membership: 'leave' },
  })
  await pairing.command('retry')
  assert.deepEqual(links.load()[0].contacts, [retired(other)])
  assert.ok(!sent.includes(other.serverName))
})

test('an older room roster refresh preserves the most recently joined room', async (t) => {
  const { host, other, links, pairing } = await joinedRooms(t, 2)
  const [first, latest] = links.load()
  assert.equal(pairing.focus(first.local.userId), latest.roomId)
  host.roster = async (id) => [id === first.roomId ? retired(other) : other]
  await pairing.command('retry')
  await t.waitFor(() => assert.ok(links.load()[0].contacts[0].retired))
  assert.equal(pairing.focus(first.local.userId), latest.roomId)
})
