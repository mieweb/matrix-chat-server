import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import test from 'node:test'
import { listen } from '../cli/http.mjs'
import { credentials } from '../cli/network.mjs'
import { pairingCodes } from '../cli/peer-code.mjs'
import { isRoster, readRoster, serveRoster } from '../cli/roster.mjs'
import { authorization, serverKeys, signature } from '../dist/federation/signing.js'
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
  return { host, guest, owner, other, former, read: () => readRoster({ ...guest, owner, roomId }) }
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
