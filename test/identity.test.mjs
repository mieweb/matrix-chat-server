import test from 'node:test'
import { createHash } from 'node:crypto'
import { sessions } from '../dist/identity.js'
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

const call = (chat, token, op = 'account/whoami', body) =>
  chat.handle(
    new Request('https://local/_matrix/client/v3/' + op, {
      method: body ? 'POST' : 'GET',
      headers: token ? { authorization: 'Bearer ' + token } : {},
      body: body ? JSON.stringify(body) : undefined,
    }),
  )

test('disabling, revoking and retiring a local account across workers', async () => {
  let active = true
  const config = options()
  config.identity.isActive = () => active
  const a = createMatrixServer(config)
  const b = createMatrixServer(config)
  const other = createMatrixServer({ ...config, serverName: 'clinic.example.org' })
  const first = await a.exchange('123')
  assert.equal(first.user_id, '@123:hospital.example.org')
  assert.equal((await other.exchange('123')).user_id, '@123:clinic.example.org')
  assert.equal((await call(other, first.access_token)).status, 401)
  assert.equal((await call(b, first.access_token)).status, 200)
  active = false
  assert.equal((await call(a, first.access_token)).status, 401)
  await b.revokeUser('123')
  active = true
  assert.equal((await call(a, first.access_token)).status, 401)
  const second = await b.exchange('123')
  await a.revokeUser('123', { retire: true })
  await b.revokeUser('123')
  await assert.rejects(a.exchange('123'))
  assert.equal((await call(b, second.access_token)).status, 401)
})

test('one-use host login tickets bind stable identities and logout affects only one device', async () => {
  const config = options()
  const sessions = new Map([
    ['ticket1', { id: 'sam', name: 'First' }],
    ['ticket2', { id: 'sam', name: 'Renamed' }],
  ])
  config.identity.consumeLoginToken = (ticket) => {
    const user = sessions.get(ticket)
    sessions.delete(ticket)
    return user ?? null
  }
  config.identity.authenticate = (session) => ({ id: session.id })
  const chat = createMatrixServer(config)
  const login = (token) =>
    call(chat, null, 'login', { type: 'm.login.token', token, user: 'admin', device_id: 'spoof' })
  const a = await (await login('ticket1')).json()
  assert.equal((await login('ticket1')).status, 403)
  const b = await (await login('ticket2')).json()
  assert.equal(a.user_id, '@sam:hospital.example.org')
  assert.equal(a.user_id, b.user_id)
  assert.notEqual(a.device_id, b.device_id)
  assert.notEqual(a.device_id, 'spoof')
  assert.equal((await call(chat, a.access_token, 'logout', {})).status, 200)
  assert.equal((await call(chat, a.access_token)).status, 401)
  assert.equal((await call(chat, b.access_token)).status, 200)
})

test('expired credentials fail without storing the bearer token in plaintext', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 123456789 })
  const config = options()
  const rows = []
  const store = config.storage
  const chat = createMatrixServer({
    ...config,
    storage: {
      ...store,
      compareAndSwap(...args) {
        rows.push(args)
        return store.compareAndSwap(...args)
      },
    },
  })
  const device = await chat.exchange('123')
  assert.ok(!JSON.stringify(rows).includes(device.access_token))
  t.mock.timers.tick(device.expires_in_ms)
  assert.equal((await call(chat, device.access_token)).status, 401)
})

test('a stale activity check cannot mint a device across a revocation', async () => {
  const config = options()
  const checked = Promise.withResolvers()
  const resume = Promise.withResolvers()
  config.identity.isActive = () => {
    checked.resolve()
    return resume.promise
  }
  const chat = createMatrixServer(config)
  const exchange = chat.exchange('sam')
  await checked.promise
  await chat.revokeUser('sam')
  resume.resolve(true)
  await assert.rejects(exchange, /Invalid or expired/)
  assert.equal((await call(chat, (await chat.exchange('sam')).access_token)).status, 200)
})

test('indexed federation lookups honor host revocation of one device', async () => {
  const { serverName, identity, storage } = options()
  let revoked
  identity.isDeviceActive = (id, hash) => id === 'sam' && hash !== revoked
  const auth = sessions(serverName, identity, storage, true)
  const a = await auth.exchange('sam')
  const b = await auth.exchange('sam')
  assert.ok((await auth.activeUntil(a.user_id, a.device_id)) > Date.now())
  revoked = createHash('sha256').update(a.access_token).digest('hex')
  assert.equal(await auth.activeUntil(a.user_id, a.device_id), undefined)
  assert.ok((await auth.activeUntil(b.user_id, b.device_id)) > Date.now())
})

test('a Matrix token can expire during an asynchronous device check', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 123456789 })
  const { serverName, identity, storage } = options()
  const auth = sessions(serverName, identity, storage, true)
  const session = await auth.exchange('sam')
  identity.isDeviceActive = async () => {
    t.mock.timers.tick(session.expires_in_ms)
    return true
  }
  assert.equal(await auth.activeUntil(session.user_id, session.device_id), undefined)
})
