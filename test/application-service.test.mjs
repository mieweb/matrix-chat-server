import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { MatrixError } from '@mieweb/matrix-chat-server'
import { createMatrixApplicationService } from '@mieweb/matrix-chat-server/application-service'

const options = {
  baseUrl: 'https://chat.example.org',
  serverName: 'chat.example.org:8448',
  prefix: 'sc_',
  asToken: 'synthetic-as-credential',
}
const userId = '@sc_alice:chat.example.org:8448'
const duplicate = [400, { errcode: 'M_USER_IN_USE' }]

async function fixture(t, ...responses) {
  const calls = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    calls.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      body: body && JSON.parse(body),
    })
    const [status, data, headers] = responses.shift() ?? [500, {}]
    response.writeHead(status, headers)
    response.end(typeof data === 'string' ? data : JSON.stringify(data))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const baseUrl = 'http://127.0.0.1:' + server.address().port
  const service = createMatrixApplicationService({ ...options, baseUrl })
  return { calls, service, alice: service.user('sc_alice') }
}

test('accepts trusted origins and scopes synthetic identities to the local namespace', () => {
  for (const baseUrl of [options.baseUrl, 'http://127.0.0.1:18101', 'http://[::1]:18101/']) {
    const service = createMatrixApplicationService({ ...options, baseUrl })
    assert.equal(service.user('sc_alice').userId, userId)
    for (const name of ['alice', 'other_sc_alice', 'sc_alice:remote.example', 'sc_alice?admin']) {
      assert.throws(() => service.user(name))
    }
  }
  for (const invalid of [
    { baseUrl: 'http://chat.example.org' },
    { baseUrl: 'https://user:password@chat.example.org' },
    { baseUrl: options.baseUrl + '/proxy' },
    { baseUrl: options.baseUrl + '?key=value' },
    { baseUrl: options.baseUrl + '#fragment' },
    { prefix: '' },
    { prefix: 'sc_.*' },
    { asToken: '' },
    { serverName: 'bad/name' },
  ])
    assert.throws(() => createMatrixApplicationService({ ...options, ...invalid }))
})

test('registers without a login and verifies a duplicate via authenticated whoami', async (t) => {
  const bound = [200, { user_id: userId }]
  const { alice, calls } = await fixture(t, bound, duplicate, bound)
  await alice.register()
  await alice.register()
  const register = {
    method: 'POST',
    url: '/_matrix/client/v3/register',
    authorization: 'Bearer ' + options.asToken,
    body: { type: 'm.login.application_service', username: 'sc_alice', inhibit_login: true },
  }
  assert.deepEqual(calls, [
    register,
    register,
    {
      method: 'GET',
      url: '/_matrix/client/v3/account/whoami?user_id=' + encodeURIComponent(userId),
      authorization: register.authorization,
      body: '',
    },
  ])
})

test('fails closed on mismatched registration, unverified duplicate, or unrelated error', async (t) => {
  const wrong = [200, { user_id: '@sc_alice:other.example' }]
  const denied = [403, { errcode: 'M_FORBIDDEN' }]
  const { alice, calls } = await fixture(t, wrong, duplicate, wrong, duplicate, denied, denied)
  await assert.rejects(alice.register(), /Unexpected Matrix user/)
  await assert.rejects(alice.register(), /Unexpected Matrix user/)
  await assert.rejects(alice.register(), { errcode: 'M_FORBIDDEN' })
  await assert.rejects(alice.register(), { errcode: 'M_FORBIDDEN' })
  assert.deepEqual(
    calls.map((call) => call.method),
    ['POST', 'POST', 'GET', 'POST', 'GET', 'POST'],
  )
})

test('encodes each segment, preserves the caller, and keeps the token out of URLs', async (t) => {
  const { alice, service, calls } = await fixture(t, [200, { event_id: '$event' }], [200, {}])
  const path = ['rooms', '!id:local', 'send', 'm.room.message', 'tx/2?#λ']
  const body = { msgtype: 'm.text', body: 'hello' }
  assert.deepEqual(await alice.request('PUT', path, { body }), { event_id: '$event' })
  await service.user('sc_bob').request('GET', ['sync'], { query: { since: 'a&user_id=other' } })
  assert.deepEqual(calls[0], {
    method: 'PUT',
    url:
      '/_matrix/client/v3/rooms/!id%3Alocal/send/m.room.message/tx%2F2%3F%23%CE%BB?user_id=' +
      encodeURIComponent(userId),
    authorization: 'Bearer ' + options.asToken,
    body,
  })
  const query = new URLSearchParams(calls[1].url.split('?')[1])
  assert.deepEqual(query.getAll('user_id'), ['@sc_bob:' + options.serverName])
  assert.equal(query.get('since'), 'a&user_id=other')
  assert.equal(query.has('access_token'), false)
})

test('rejects traversal and caller-supplied credentials before contacting the server', async (t) => {
  const { alice, calls } = await fixture(t)
  for (const part of ['.', '..']) await assert.rejects(alice.request('GET', [part, 'admin']))
  for (const query of [{ user_id: '@other:local' }, { access_token: 'other' }]) {
    await assert.rejects(alice.request('GET', ['sync'], { query }))
  }
  assert.equal(calls.length, 0)
})

test('does not follow redirects even to the same origin', async (t) => {
  const { alice, calls } = await fixture(t, [307, {}, { location: '/unexpected' }], [200, {}])
  await assert.rejects(alice.request('GET', ['sync']))
  assert.equal(calls.length, 1)
})

test('does not propagate upstream response text or reflected credentials in errors', async (t) => {
  const { alice } = await fixture(
    t,
    [403, { errcode: 'M_FORBIDDEN', error: options.asToken }],
    [502, options.asToken],
    [500, { errcode: options.asToken }],
    [200, options.asToken],
  )
  for (const status of [403, 502, 500, 502]) {
    await assert.rejects(alice.request('GET', ['sync']), (error) => {
      assert.ok(error instanceof MatrixError)
      assert.equal(error.status, status)
      assert.equal(error.errcode, status === 403 ? 'M_FORBIDDEN' : 'M_UNKNOWN')
      assert.equal((error.stack + JSON.stringify(error)).includes(options.asToken), false)
      return true
    })
  }
})
