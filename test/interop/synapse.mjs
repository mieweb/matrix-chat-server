// Run via synapse.sh inside its disposable container. No application services.
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import Fastify from 'fastify'
import { roomFixture } from './room.mjs'
import { createMemoryStorage, createMatrixServer } from '@mieweb/matrix-chat-server'

if (
  !existsSync('/.dockerenv') ||
  Object.values(networkInterfaces())
    .flat()
    .some((ip) => !ip.internal)
)
  throw new Error('Run this test in the isolated fixture with bash test/interop/synapse.sh')

const tls = (file) => readFileSync('/var/lib/superchat-synapse/' + file, 'utf8')
const serverName = 'fastify.superchat.test:18442'
const peer = 'hono.superchat.test:18441'
const api = '/_matrix/client/v3/'
const client = 'http://127.0.0.1:18101' + api
const type = 'org.mieweb.test'
const username = 'test-' + randomUUID()
const registration = await fetch(client + 'register', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    username,
    password: randomUUID(),
    auth: { type: 'm.login.dummy' },
  }),
})
assert.equal(registration.status, 200)
const remote = await registration.json()
const auth = (session) => ({
  authorization: 'Bearer ' + session.access_token,
  'content-type': 'application/json',
})
const message = (to, body) => ({ messages: { [to.user_id]: { [to.device_id]: { body } } } })

// Bootstrap the test pin over the temporary CA's verified HTTPS connection.
const keys = await fetch('https://' + peer + '/_matrix/key/v2/server')
assert.equal(keys.status, 200)
const { verify_keys } = await keys.json()
const [keyId] = Object.keys(verify_keys)
const signer = { keyId: 'ed25519:native', privateKey: generateKeyPairSync('ed25519').privateKey }
const pin = {
  serverName: peer,
  keyId,
  publicKey: verify_keys[keyId].key,
  address: '127.0.0.1',
  ca: tls('ca.pem'),
}
const storage = createMemoryStorage()
const chat = createMatrixServer({
  serverName,
  storage,
  identity: {
    authenticate: (id) => (id === 'alice' ? { id } : null),
    isActive: (id) => id === 'alice',
  },
  federation: {
    deviceTypes: [type],
    rooms: true,
    signer,
    peers: [pin],
    profile: (id, origin) =>
      id === 'alice' && origin === peer ? { displayname: 'Alice at Fastify' } : null,
  },
})
const app = Fastify({ https: { key: tls('fastify/tls.key'), cert: tls('fastify/tls.pem') } })
const checkRoom = roomFixture({ app, serverName, signer, pin, remote, clientUrl: client, storage })
let fetchedKeys = false
app.addHook('onRequest', async (req) => {
  if (req.url.startsWith('/_matrix/key/v2/server')) fetchedKeys = true
})
await app.register(chat.fastify())
await app.listen({ host: '127.0.0.1', port: 18442 })
try {
  await chat.federation.verifyPeer(peer)
  assert.equal((await chat.federation.queryProfile(remote.user_id)).displayname, username)
  assert.ok(fetchedKeys, 'Synapse must fetch native keys to verify the signed query')
  console.log(
    'Fastify → Synapse passed. Synapse fetched native keys and accepted a signed profile query.',
  )

  // Ask the independent client endpoint. Synapse constructs and signs the
  // server-to-server request to Fastify using its own federation client.
  const profile = await fetch(client + 'profile/' + encodeURIComponent('@alice:' + serverName))
  assert.equal(profile.status, 200)
  assert.equal((await profile.json()).displayname, 'Alice at Fastify')
  console.log(
    'Synapse → Fastify passed. Native TypeScript accepted Synapse’s signed profile query.',
  )

  const local = await chat.exchange('alice')
  const send = 'sendToDevice/' + type + '/txn1'
  const outgoing = await app.inject({
    method: 'PUT',
    url: api + send,
    headers: auth(local),
    payload: message(remote, 'From Fastify'),
  })
  assert.equal(outgoing.statusCode, 200)
  assert.equal(await chat.federation.flush(peer), 1)
  const inbox = await fetch(client + 'sync', { headers: auth(remote) })
  assert.equal(inbox.status, 200)
  assert.deepEqual((await inbox.json()).to_device.events, [
    { type, sender: local.user_id, content: { body: 'From Fastify' } },
  ])

  const sync = async (suffix = '') => {
    const response = await app.inject({
      method: 'GET',
      url: api + 'sync' + suffix,
      headers: auth(local),
    })
    assert.equal(response.statusCode, 200)
    return response.json()
  }
  const { next_batch } = await sync()
  const sent = await fetch(client + send, {
    method: 'PUT',
    headers: auth(remote),
    body: JSON.stringify(message(local, 'From Synapse')),
  })
  assert.equal(sent.status, 200)
  const update = await sync('?timeout=10000&since=' + encodeURIComponent(next_batch))
  assert.deepEqual(update.to_device.events, [
    { type, sender: remote.user_id, content: { body: 'From Synapse' } },
  ])
  console.log('Both peers delivered signed transactions to the targeted devices through /sync.')
  await checkRoom(chat, local)
} finally {
  await app.close()
}
