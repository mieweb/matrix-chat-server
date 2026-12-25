import test from 'node:test'
import assert from 'node:assert/strict'
import { createMatrixServer, createMemoryStorage } from '../dist/index.js'

const options = () => ({
  serverName: 'hospital.example.org',
  storage: createMemoryStorage(),
  identity: { authenticate: (id) => ({ id }), isActive: () => true },
})
test('refuse invalid server names, local IDs and accidental federation', async () => {
  for (const serverName of ['', 'a/b', 'domain:0', 'm:a:b', 'host:65536', 'user@host'])
    assert.throws(() => createMatrixServer({ ...options(), serverName }))
  assert.throws(() => createMatrixServer({ ...options(), federation: true }))
  const chat = createMatrixServer(options())
  for (const id of ['alice:a', '@alice', '', 'a\nb', 'A', 'a'.repeat(256)])
    await assert.rejects(chat.exchange(id))
})
test('host errors keep account and driver details private', async () => {
  const config = options()
  const chat = createMatrixServer(config)
  const device = await chat.exchange('sam')
  config.identity.isActive = () => {
    throw new Error('private host details')
  }
  const res = await chat.handle(
    new Request('http://local/_matrix/client/v3/account/whoami', {
      headers: { authorization: 'Bearer ' + device.access_token },
    }),
  )
  assert.equal(res.status, 500)
  assert.doesNotMatch(await res.text(), /private host/)
})
