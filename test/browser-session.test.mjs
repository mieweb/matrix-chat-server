import assert from 'node:assert/strict'
import test from 'node:test'
import { withRenewal } from '../browser/session.mjs'
import { createClient } from '../examples/superchat/client.mjs'

const expired = { user_id: '@sam:chat.test', expires_in_ms: 0, credential: 'device' }

test(
  'a busy session endpoint reconnects the same watcher with a renewed token',
  { timeout: 10000 },
  async (t) => {
    const room = '!room:chat.test'
    const controller = new AbortController()
    const failures = [503, 429]
    t.mock.method(globalThis, 'fetch', async (path, { headers }) => {
      if (path === '/api/session') {
        assert.equal(headers.authorization, 'Bearer device')
        if (failures.length) return new Response(null, { status: failures.shift() })
        return Response.json({ ...expired, expires_in_ms: 3600000, access_token: 'renewed' })
      }
      assert.equal(headers.authorization, 'Bearer renewed')
      if (path.endsWith('/sync'))
        return Response.json({ rooms: { join: { [room]: { timeline: { events: [] } } } } })
      assert.match(path, /\/messages\?/)
      return Response.json({ chunk: [] })
    })
    const client = createClient(room, withRenewal(expired), controller.signal)
    const states = []
    const updates = []
    await client.watch(
      (messages) => updates.push(messages),
      (state) => {
        states.push(state)
        if (state === 'Connected') controller.abort()
      },
    )
    assert.deepEqual(states, ['Reconnecting', 'Reconnecting', 'Connected'])
    assert.deepEqual(updates, [[]])
  },
)

test('a rejected credential stops the watcher without retrying', async (t) => {
  for (const status of [401, 403]) {
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }))
    const client = createClient(
      '!room:chat.test',
      withRenewal(expired),
      new AbortController().signal,
    )
    await assert.rejects(client.watch(assert.fail, assert.fail), { status })
  }
})

const publicLink = 'https://www.enterprisehealth.com'
const modeParam = 'org.mieweb.superchat.mode'
const local = { user_id: '@sam:chat.test:8448', access_token: 'matrix-only' }
const mediaId = 'X'.repeat(32)
const media = 'mxc://chat.test:8448/' + mediaId
const preview = {
  'og:title': 'Enterprise Health',
  'og:image': media,
  'og:image:alt': 'Enterprise Health logo',
}
const imageRequest = { signal: new AbortController().signal, mode: 'image' }
function previews(session = local, signal = new AbortController().signal) {
  return createClient('!room:chat.test', session, signal, { linkPreviews: true }).resolveLinkPreview
}

test('SuperChat sends only the chosen mode and preserves it through edits', async (t) => {
  const payloads = []
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    payloads.push(JSON.parse(body))
    return Response.json({})
  })
  const client = createClient('!room:chat.test', local, imageRequest.signal, { linkPreviews: true })
  for (const mode of ['url', 'text', 'image']) {
    await client.send(publicLink, [], mode)
    await client.edit('$original', 'See ' + publicLink, [], mode)
    const content = {
      msgtype: 'm.text',
      body: publicLink,
      'org.mieweb.superchat.context': [],
      'org.mieweb.superchat.link_preview': mode,
    }
    assert.deepEqual(payloads.shift(), content)
    assert.deepEqual(payloads.shift()['m.new_content'], { ...content, body: 'See ' + publicLink })
  }
})

test('URL only skips all lookups and text never requests an image', async (t) => {
  const calls = t.mock.method(globalThis, 'fetch', async () => Response.json(preview))
  const resolve = previews()
  for (const mode of ['url', 'invalid'])
    assert.equal(await resolve(publicLink, { ...imageRequest, mode }), null)
  assert.equal(calls.mock.callCount(), 0)
  for (const mode of [undefined, 'text']) {
    const result = await resolve(publicLink, { ...imageRequest, mode })
    assert.equal(result.title, preview['og:title'])
    assert.equal(result.image, undefined)
  }
  assert.equal(calls.mock.callCount(), 2)
  for (const {
    arguments: [path],
  } of calls.mock.calls)
    assert.equal(
      path,
      '/_matrix/client/v1/media/preview_url?' + new URLSearchParams({ url: publicLink }),
    )
})

test('image mode renews the same-origin Matrix token for the local thumbnail', async (t) => {
  const session = withRenewal({ ...expired, ...local, expires_in_ms: 300000 })
  const thumb =
    '/_matrix/client/v1/media/thumbnail/chat.test%3A8448/' +
    mediaId +
    '?width=640&height=360&method=scale'
  const endpoint =
    '/_matrix/client/v1/media/preview_url?' +
    new URLSearchParams({ url: publicLink, [modeParam]: 'image' })
  const paths = []
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    paths.push(path)
    const token = options.headers.authorization
    if (path === '/api/session') {
      assert.equal(token, 'Bearer device')
      return Response.json({ ...local, expires_in_ms: 300000, access_token: 'renewed' })
    }
    assert.equal(options.redirect, 'error')
    assert.equal(options.credentials, 'omit')
    if (path === endpoint) {
      assert.equal(token, 'Bearer matrix-only')
      return Response.json(preview)
    }
    assert.equal(path, thumb)
    if (token === 'Bearer matrix-only') return new Response(null, { status: 401 })
    assert.equal(token, 'Bearer renewed')
    return new Response('bytes', { headers: { 'content-type': 'image/png' } })
  })
  const result = await previews(session)(publicLink, imageRequest)
  assert.deepEqual(paths, [endpoint, thumb, '/api/session', thumb])
  assert.equal(result.image.type, 'image/png')
  assert.equal(await result.image.text(), 'bytes')
  assert.equal(result.imageAlt, preview['og:image:alt'])
})

test('untrusted image locations never receive a request or a token', async (t) => {
  const sources = [
    'https://elsewhere.example.org/image.png',
    media.replace('8448', '443'),
    media + '?secret',
    media + '/extra',
    'mxc://chat.test:8448/..',
  ]
  for (const source of sources) {
    const request = t.mock.method(globalThis, 'fetch', async () =>
      Response.json({ ...preview, 'og:image': source }),
    )
    const card = await previews()(publicLink, imageRequest)
    assert.equal(request.mock.callCount(), 1)
    assert.equal(card.image, undefined)
    assert.equal(card.title, preview['og:title'])
    request.mock.restore()
  }
})

test('expired, oversized and unsupported thumbnails fall back to text', async (t) => {
  for (const response of [
    new Response(null, { status: 404 }),
    new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }),
    new Response(new Uint8Array(256 * 1024 + 1), { headers: { 'content-type': 'image/jpeg' } }),
    new Response('small', {
      headers: { 'content-type': 'image/webp', 'content-length': '999999' },
    }),
  ]) {
    const request = t.mock.method(globalThis, 'fetch', async (path) =>
      path.includes('/thumbnail/') ? response : Response.json(preview),
    )
    const card = await previews()(publicLink, imageRequest)
    assert.equal(request.mock.callCount(), 2)
    assert.equal(card.title, preview['og:title'])
    assert.equal(card.image, undefined)
    request.mock.restore()
  }
})

test('an edit or room change cancels a pending thumbnail', async (t) => {
  for (const change of ['edit', 'room']) {
    const message = new AbortController()
    const room = new AbortController()
    const started = Promise.withResolvers()
    const request = t.mock.method(globalThis, 'fetch', async (path, { signal }) => {
      if (!path.includes('/thumbnail/')) return Response.json(preview)
      started.resolve()
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      )
    })
    const pending = previews(local, room.signal)(publicLink, {
      mode: 'image',
      signal: message.signal,
    })
    await started.promise
    if (change === 'edit') message.abort()
    else room.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    request.mock.restore()
  }
})
