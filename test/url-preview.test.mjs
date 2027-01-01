import assert from 'node:assert/strict'
import test from 'node:test'
import { createMatrixServer, createMemoryStorage } from '../dist/index.js'

const url = 'https://docs.example.org/arrival'
const endpoint = '/_matrix/client/v1/media/preview_url'
const capabilities = '/_matrix/client/v3/capabilities'
const lookup = (target = url) => endpoint + '?' + new URLSearchParams({ url: target })
async function setup(urlPreview, authorize) {
  const chat = createMatrixServer({
    serverName: 'local.test',
    storage: createMemoryStorage(),
    identity: { authenticate: (id) => ({ id }), isActive: () => true, authorize },
    urlPreview,
  })
  const { access_token } = await chat.exchange('alex')
  function request(path, { token = access_token, signal } = {}) {
    const headers = token ? { authorization: 'Bearer ' + token } : {}
    return chat.handle(new Request('https://local.test' + path, { headers, signal }))
  }
  async function get(path, status = 200, login = true) {
    const response = await request(path, { token: login ? access_token : null })
    const data = await response.json()
    assert.equal(response.status, status, JSON.stringify(data))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return data
  }
  return { get, request, exchange: chat.exchange }
}

test('Matrix previews require a session and a host policy', async () => {
  const { get } = await setup()
  assert.equal((await get(capabilities)).capabilities['m.preview_url'].enabled, false)
  await get(lookup(), 401, false)
  assert.equal((await get(lookup(), 403)).errcode, 'M_FORBIDDEN')
  let calls = 0
  const { get: denied } = await setup(
    async () => {
      calls++
      return { title: 'No' }
    },
    (_, { path }) => path[0] !== 'media',
  )
  assert.equal((await denied(capabilities)).capabilities['m.preview_url'].enabled, false)
  await denied(lookup(), 403)
  assert.equal(calls, 0)
})

test('approved requests return only text, honor ts and leave the original destination in the message', async () => {
  const requests = []
  const { get } = await setup(async (target, context) => {
    requests.push([target.href, context.userId, context.ts, !!context.signal])
    return {
      title: '  Arrival guide  ',
      siteName: 'Clinic',
      description: '  Directions  ',
      image: 'https://elsewhere.example.org/track',
      url: 'https://elsewhere.example.org/',
    }
  })
  assert.equal((await get(capabilities)).capabilities['m.preview_url'].enabled, true)
  assert.deepEqual(await get(lookup() + '&ts=123'), {
    'og:title': 'Arrival guide',
    'og:description': 'Directions',
    'og:site_name': 'Clinic',
  })
  assert.deepEqual(requests, [[url, '@alex:local.test', 123, true]])
  for (const href of [
    endpoint,
    lookup() + '&url=x',
    lookup() + '&ts=x',
    lookup() + '&ts=1&ts=2',
    lookup('not a url'),
  ])
    await get(href, 400)
  for (const href of [
    'http://docs.example.org/',
    'https://local.test:9443/',
    'https://user:passwd@example.org/',
    'https://localhost/',
    'https://staff.local/',
    'https://office.internal/',
    'https://docs.example.org:8443/',
    'https://docs.example.org/?',
    'https://docs.example.org/#',
    'https://127.1/',
    'https://8.8.8.8/',
    'https://127.0.0.1/',
    'https://[::1]/',
    url + '?access_token=secret',
    url + '#invite=secret',
  ])
    await get(lookup(href), 403)
  assert.equal(requests.length, 1)
})

test('a missing preview returns an empty object and resolver failures stay private', async () => {
  const { get } = await setup(async () => null)
  assert.deepEqual(await get(lookup()), {})
  const { get: unavailable } = await setup(async () => {
    throw new Error('Internal provider failure for ' + url)
  })
  const failure = await unavailable(lookup(), 502)
  assert.doesNotMatch(JSON.stringify(failure), /Internal provider failure|docs\.example\.org/)
})

test('the preview budget limits one user without denying another', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 31) })
  const { request, exchange } = await setup(async () => null)
  let limited
  for (let i = 0; i < 100; i++) {
    const response = await request(lookup(url + '/' + i))
    if (response.status === 429) {
      limited = await response.json()
      break
    }
    assert.equal(response.status, 200)
  }
  assert.equal(limited?.errcode, 'M_LIMIT_EXCEEDED')
  const { access_token: token } = await exchange('sam')
  assert.equal((await request(lookup(), { token })).status, 200)
  t.mock.timers.tick(60_000)
  assert.equal((await request(lookup())).status, 200)
})

test('aborting the client request cancels the in-flight preview lookup', async () => {
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const { request } = await setup(async (_, { signal }) => {
    started.resolve(signal)
    return finish.promise
  })
  const controller = new AbortController()
  const response = request(lookup(), { signal: controller.signal })
  const signal = await Promise.race([started.promise, response])
  assert.ok(signal instanceof AbortSignal)
  assert.equal(signal.aborted, false)
  controller.abort()
  assert.equal(signal.aborted, true)
  assert.deepEqual(await (await response).json(), {})
  finish.resolve({ title: 'Too late' })
})

test('preview concurrency is bounded and cancellation frees the slot without waiting for the host', async () => {
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  let count = 0
  const { request } = await setup(async () => {
    if (++count === 8) started.resolve()
    return finish.promise
  })
  const controller = new AbortController()
  const busy = Array.from({ length: 8 }, () => request(lookup(), { signal: controller.signal }))
  await started.promise
  assert.equal((await request(lookup())).status, 429)
  controller.abort()
  await Promise.all(busy)
  finish.resolve(null)
  assert.equal((await request(lookup())).status, 200)
})

test('preview text is bounded by character and strips misleading direction controls', async () => {
  const { get } = await setup(async () => ({
    title: 'A\u202e\nB',
    description: '📕'.repeat(400),
    siteName: ' '.repeat(20),
  }))
  assert.deepEqual(await get(lookup()), {
    'og:title': 'A B',
    'og:description': '📕'.repeat(360),
  })
})
