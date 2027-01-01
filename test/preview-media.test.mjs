import assert from 'node:assert/strict'
import https from 'node:https'
import { Readable, Writable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import test from 'node:test'
import { PhotonImage } from '@cf-wasm/photon/node'
import Fastify from 'fastify'
import { imageSize } from 'image-size'
import { createMatrixServer, createMemoryStorage, mxcDownloadPath } from '../dist/index.js'

const page = 'https://www.enterprisehealth.com/'
const image = 'https://images.example.org/logo.png'
const base = '/_matrix/client/v1/media/'
const textLookup = base + 'preview_url?' + new URLSearchParams({ url: page })
const lookup = textLookup + '&org.mieweb.superchat.mode=image'
const serverName = 'local.test:8448'
const title = 'Enterprise Health'
function png() {
  using source = new PhotonImage(new Uint8Array(32 * 16 * 4), 32, 16)
  return source.get_bytes()
}

function server({ urlPreview = true, authorize, media } = {}) {
  return createMatrixServer({
    serverName,
    storage: createMemoryStorage(),
    identity: { authenticate: (id) => ({ id }), isActive: () => true, authorize },
    urlPreview,
    media,
  })
}

async function host(t, options) {
  const chat = server(options)
  const app = Fastify()
  t.after(() => app.close())
  await app.register(chat.fastify())
  return async (user, url = lookup, status = 200) => {
    const token = user && (await chat.exchange(user)).access_token
    const headers = token ? { authorization: 'Bearer ' + token, cookie: 'private=1' } : {}
    const response = await app.inject({ method: 'GET', url, headers })
    assert.equal(response.statusCode, status)
    return response
  }
}

// Replace only the two public HTTPS responses. Keep Fastify, Matrix sessions,
// HTML parsing, thumbnail encoding and cache admission in the test.
function upstream(
  t,
  { src = image, type = 'image/png', body = png(), status = 200, headers, onImage } = {},
) {
  const html = Buffer.from(`<head><title>${title}</title>
    <meta property="og:image" content="${src}">
    <meta property="og:image:alt" content="Enterprise Health logo"></head>`)
  return t.mock.method(
    https,
    'request',
    (url, options, respond) =>
      new Writable({
        final(done) {
          const document = url.href === page
          if (!document) onImage?.()
          const response = Readable.from([document ? html : body])
          response.statusCode = document ? 200 : status
          response.headers = document
            ? { 'content-type': 'text/html' }
            : { 'content-type': type, ...headers }
          respond(response)
          done()
        },
      }),
  ).mock
}

function thumbnail(card) {
  const uri = card['og:image']
  assert.match(uri, /^mxc:\/\/local\.test:8448\/[\w-]{32}$/)
  return (
    base +
    'thumbnail/' +
    encodeURIComponent(serverName) +
    '/' +
    uri.split('/').at(-1) +
    '?width=640&height=360&method=scale'
  )
}

test('Fastify keeps preview thumbnails and private attachments separate when both are enabled', async (t) => {
  const source = png()
  const objects = new Map()
  const chat = server({
    urlPreview: async () => ({ title, image: { type: 'image/png', bytes: source } }),
    media: {
      maxUploadSize: 1024 * 1024,
      store: {
        async put(bytes) {
          const id = String(objects.size)
          objects.set(id, await buffer(bytes))
          return id
        },
        async get(id) {
          return objects.has(id) ? Readable.from([objects.get(id)]) : null
        },
        async remove(id) {
          objects.delete(id)
        },
      },
    },
  })
  const app = Fastify()
  t.after(() => app.close())
  await app.register(chat.fastify())
  const { access_token } = await chat.exchange('sam')
  const headers = { authorization: 'Bearer ' + access_token }
  const get = (url) => app.inject({ method: 'GET', url, headers })
  const card = (await get(lookup)).json()
  const preview = await get(thumbnail(card))
  assert.equal(preview.statusCode, 200)
  assert.equal(imageSize(preview.rawPayload).type, 'jpg')
  assert.equal((await get(mxcDownloadPath(card['og:image']))).statusCode, 404)
  assert.equal(objects.size, 0)

  const uploaded = await app.inject({
    method: 'POST',
    url: '/_matrix/media/v3/upload',
    headers: { ...headers, 'content-type': 'image/png' },
    payload: Buffer.from(source),
  })
  assert.equal(uploaded.statusCode, 200)
  const file = await get(mxcDownloadPath(uploaded.json().content_uri))
  assert.equal(file.statusCode, 200)
  assert.deepEqual(file.rawPayload, Buffer.from(source))
  assert.equal(objects.size, 1)
})

test('Fastify serves a private JPEG after a shared public lookup and expires the grant', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const requests = upstream(t)
  const get = await host(t)
  const [sam, alex] = await Promise.all([get('sam'), get('alex')])
  const card = sam.json()
  assert.deepEqual(card, alex.json())
  assert.equal(card['og:image:type'], 'image/jpeg')
  assert.equal(card['og:image:alt'], 'Enterprise Health logo')
  assert.equal(card['og:image:width'], 32)
  assert.equal(card['og:image:height'], 16)
  const path = thumbnail(card)
  await get(null, path, 401)
  await get('pat', path, 404)
  await get('sam', path.replace('local.test', 'other.test'), 404)
  await get('sam', path + '&width=2', 400)
  await get('sam', path.replace('scale', 'crop'), 400)
  const jpg = await get('sam', path)
  assert.equal(jpg.headers['content-type'], 'image/jpeg')
  assert.equal(jpg.headers['cache-control'], 'private, no-store')
  assert.equal(jpg.headers['x-content-type-options'], 'nosniff')
  assert.equal(jpg.rawPayload.length, card['matrix:image:size'])
  assert.deepEqual(imageSize(jpg.rawPayload), { type: 'jpg', width: 32, height: 16 })
  assert.deepEqual((await get('pat')).json(), card)
  assert.deepEqual((await get('pat', path)).rawPayload, jpg.rawPayload)
  assert.deepEqual(
    requests.calls.map((call) => call.arguments[0].href),
    [page, image],
  )
  for (const {
    arguments: [, options],
  } of requests.calls) {
    assert.equal(options.agent, false)
    assert.equal(typeof options.lookup, 'function')
    const headers = new Headers(options.headers)
    for (const name of ['authorization', 'cookie', 'referer'])
      assert.equal(headers.has(name), false)
  }
  t.mock.timers.tick(15 * 60_000 - 1)
  await get('alex', path)
  t.mock.timers.tick(1)
  await get('sam', path, 404)
  assert.notEqual(thumbnail((await get('sam')).json()), path)
  assert.equal(requests.callCount(), 4)
})

test('the overall deadline preserves page text while a thumbnail is pending', async (t) => {
  const get = await host(t)
  const deadline = new AbortController()
  const timeout = AbortSignal.timeout
  t.mock.method(AbortSignal, 'timeout', (ms) => (ms === 5000 ? deadline.signal : timeout(ms)))
  const requests = upstream(t, { onImage: () => deadline.abort() })
  assert.deepEqual((await get('sam')).json(), { 'og:title': title })
  assert.equal(requests.callCount(), 2)
})

async function readCard(chat, signal) {
  const token = (await chat.exchange('sam')).access_token
  const response = await chat.handle(
    new Request('https://' + serverName + lookup, {
      headers: { authorization: 'Bearer ' + token },
      signal,
    }),
  )
  return response.json()
}

test('a disconnected reader cancels the last pending image request without a card', async (t) => {
  const controller = new AbortController()
  const requests = upstream(t, { onImage: () => controller.abort() })
  const result = await readCard(server(), controller.signal)
  assert.equal(requests.calls[1].arguments[1].signal.aborted, true)
  assert.deepEqual(result, {})
})

test('disconnect during application thumbnail processing discards the whole card', async () => {
  const controller = new AbortController()
  const chat = server({
    urlPreview: async () => {
      // The resolver finishes before the next turn, while the worker is still running.
      setImmediate(() => controller.abort())
      return { title, image: { type: 'image/png', bytes: png() } }
    },
  })
  const result = await readCard(chat, controller.signal)
  assert.equal(controller.signal.aborted, true)
  assert.deepEqual(result, {})
})

test('a text lookup grants no access to an existing image and never fetches another image', async (t) => {
  const requests = upstream(t)
  const get = await host(t)
  const path = thumbnail((await get('sam')).json())
  assert.deepEqual((await get('pat', textLookup)).json(), { 'og:title': title })
  await get('pat', path, 404)
  assert.equal(requests.calls.filter((call) => call.arguments[0].href === image).length, 1)
})

for (const [name, options] of [
  ['private IP', { src: 'https://192.168.0.1/secret' }],
  ['redirect', { status: 302, headers: { location: 'https://elsewhere.example.org/' } }],
  ['HTML', { type: 'text/html', body: Buffer.from('<html>no image</html>') }],
  ['wrong raster type', { type: 'image/jpeg' }],
  ['oversized content length', { headers: { 'content-length': '2097153' } }],
  ['oversized stream', { body: Buffer.alloc(2 * 1024 * 1024 + 1) }],
]) {
  test('Open Graph falls back to text for a thumbnail with ' + name, async (t) => {
    const requests = upstream(t, options)
    const get = await host(t)
    assert.deepEqual((await get('sam')).json(), { 'og:title': title })
    assert.deepEqual(
      requests.calls.map((call) => call.arguments[0].href),
      options.src ? [page] : [page, image],
    )
  })
}

test('application providers are private and thumbnail reads recheck both host permissions', async (t) => {
  const requests = upstream(t)
  const bytes = png()
  let blocked
  const get = await host(t, {
    authorize: (_, { path }) => path[1] !== blocked,
    urlPreview: async (_, { userId }) => ({ title: userId, image: { type: 'image/png', bytes } }),
  })
  const first = (await get('sam')).json()
  const second = (await get('alex')).json()
  assert.notEqual(first['og:title'], second['og:title'])
  const path = thumbnail(first)
  assert.notEqual(path, thumbnail(second))
  await get('alex', path, 404)
  await get('sam', path)
  for (blocked of ['thumbnail', 'preview_url']) await get('sam', path, 403)
  assert.equal(requests.callCount(), 0)
})
