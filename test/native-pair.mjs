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

async function installation(serverName, user) {
  const { privateKey } = generateKeyPairSync('ed25519')
  const keyId = 'ed25519:test'
  const pin = federationPublicKey({ keyId, privateKey })
  const socket = createServer()
  await new Promise((resolve, reject) =>
    socket.once('error', reject).listen({ host, port: 0 }, resolve),
  )
  const port = socket.address().port
  return {
    user,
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
      ca: https.cert,
    },
  }
}

async function client(app, session, path, payload) {
  const response = await app.inject({
    method: payload ? 'PUT' : 'GET',
    url: '/_matrix/client/v3/' + path,
    payload,
    headers: { authorization: 'Bearer ' + session.access_token },
  })
  assert.equal(response.statusCode, 200, path)
  return response.json()
}

test('packed Fastify peers resume a signed device transaction after both ChimeraDB clients restart', async (t) => {
  const one = await installation('one.example.test', 'alice')
  const two = await installation('two.example.test', 'sam')
  const attempts = []
  async function start(here, remote) {
    if (here.socket.listening) await new Promise((resolve) => here.socket.close(resolve))
    const db = (here.db = await MongoClient.connect(uri))
    const app = (here.app = Fastify({ https }))
    app.get('/health', async () => ({ ok: true }))
    // The recipient commits the first transaction but the sender sees a 503.
    app.addHook('onSend', async (request, reply, body) => {
      if (request.url.startsWith('/_matrix/federation/v1/send/')) {
        attempts.push({ url: request.url, status: reply.statusCode })
        if (attempts.length === 1) reply.code(503)
      }
      return body
    })
    here.chat = createMatrixServer({
      serverName: here.serverName,
      storage: createDocumentStorage(db.db().collection(here.collection)),
      identity: {
        authenticate: (id) => (id === here.user ? { id } : null),
        isActive: (id) => id === here.user,
      },
      federation: {
        signer: here.signer,
        peers: [remote.peer],
        deviceTypes: [type],
        profile: (id, origin) =>
          id === here.user && origin === remote.serverName ? { displayname: id } : null,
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
  await stop()
  await start(one, two)
  await start(two, one)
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
