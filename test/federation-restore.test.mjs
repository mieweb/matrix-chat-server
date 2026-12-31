import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import {
  createMatrixServer,
  createMemoryStorage,
  federationPublicKey,
  verifyFederationRestore,
} from '../dist/index.js'

const key = () => ({
  keyId: 'ed25519:pilot',
  privateKey: generateKeyPairSync('ed25519').privateKey,
})
const pin = (signer) => ({ keyId: signer.keyId, publicKey: federationPublicKey(signer) })
const serverName = 'host.test'
const signer = key()
const expected = pin(signer)
const peer = { serverName: 'peer.test', ...pin(key()) }
const identity = { authenticate: (id) => ({ id }), isActive: () => true }
const host = (storage, requireExistingIdentity) =>
  createMatrixServer({
    serverName,
    storage,
    identity,
    federation: { signer, peers: [peer], requireExistingIdentity },
  })
const refused = { message: 'Federation restore verification failed' }

test('offline verification reads the existing binding without enrolling a missing signer', async () => {
  const base = createMemoryStorage()
  let writes = 0
  const storage = {
    read: base.read,
    async compareAndSwap() {
      writes++
      throw Error('unexpected write')
    },
  }
  const snapshot = { serverName, storage, signer, expected }
  await assert.rejects(verifyFederationRestore(snapshot), refused)
  await assert.rejects(host(storage, true).federation.ready(), /identity mismatch/)
  assert.throws(() => host(base, 'false'), /identity policy/)
  assert.throws(() => host(base, null), /identity policy/)
  await host(base).federation.ready()
  await verifyFederationRestore(snapshot)
  await host(storage, true).federation.ready()
  assert.equal(writes, 0)
})

test('restore rejects the wrong server, signer, pin, corrupt binding and storage failure privately', async () => {
  const storage = createMemoryStorage()
  await host(storage).federation.ready()
  const other = key()
  const snapshot = { serverName, storage, signer, expected }
  for (const override of [
    { serverName: peer.serverName },
    { signer: other },
    { signer: undefined },
    { signer: other, expected: pin(other) },
    { expected: pin(other) },
    { expected: undefined },
    { expected: { ...expected, keyId: 'ed25519:unexpected' } },
    {
      storage: {
        async read() {
          throw Error('confidential database connection')
        },
      },
    },
  ])
    await assert.rejects(verifyFederationRestore({ ...snapshot, ...override }), refused)
  await storage.compareAndSwap(serverName + '/federation/identity', 1, '{}')
  await assert.rejects(verifyFederationRestore(snapshot), refused)
  await assert.rejects(host(storage).federation.ready(), /identity mismatch/)
})

test('media sharing checks strict restore before opening the room journal', async () => {
  const base = createMemoryStorage()
  let opened = false
  const storage = {
    ...base,
    async read(key) {
      if (key === serverName + '/rooms') opened = true
      return base.read(key)
    },
  }
  const chat = createMatrixServer({
    serverName,
    storage,
    identity,
    media: { store: {}, maxUploadSize: 1000 },
    federation: { signer, peers: [peer], requireExistingIdentity: true },
  })
  await storage.compareAndSwap(
    serverName + '/media/photo',
    0,
    JSON.stringify({ owner: '@alice:host.test', key: 'private' }),
  )
  const { access_token } = await chat.exchange('bob')
  const response = await chat.handle(
    new Request('https://host.test/_matrix/client/v1/media/download/host.test/photo', {
      headers: { authorization: 'Bearer ' + access_token },
    }),
  )
  assert.equal(response.status, 500)
  assert.equal(opened, false)
})
