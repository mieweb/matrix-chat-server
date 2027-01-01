import assert from 'node:assert/strict'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'
import { createMatrixServer, createMemoryStorage } from '../dist/index.js'

const target = 'https://docs.example.org/arrival'

async function preview(t, html, { status = 200, headers = {} } = {}) {
  // Keep the real provider, parser and Matrix handler. Only replace the HTTPS exchange.
  const request = t.mock.method(
    https,
    'request',
    (url, options, onResponse) =>
      new Writable({
        final(done) {
          const page = Readable.from([html].flat().map((chunk) => Buffer.from(chunk)))
          page.statusCode = status
          page.headers = { 'content-type': 'text/html; charset=utf-8', ...headers }
          onResponse(page)
          done()
        },
      }),
  )
  syncBuiltinESMExports()
  t.after(() => {
    request.mock.restore()
    syncBuiltinESMExports()
  })

  const chat = createMatrixServer({
    serverName: 'local.test',
    storage: createMemoryStorage(),
    identity: { authenticate: (id) => ({ id }), isActive: () => true },
    urlPreview: true,
  })
  const { access_token } = await chat.exchange('alex')
  const endpoint = new URL('https://local.test/_matrix/client/v1/media/preview_url')
  endpoint.searchParams.set('url', target)
  const response = await chat.handle(
    new Request(endpoint, {
      headers: { authorization: 'Bearer ' + access_token, cookie: 'session=private' },
    }),
  )

  assert.equal(response.status, 200)
  assert.equal(request.mock.callCount(), 1)
  const [url, options] = request.mock.calls[0].arguments
  assert.equal(url.href, target)
  assert.equal(options.agent, false)
  assert.equal(typeof options.lookup, 'function')
  const outgoing = new Headers(options.headers)
  assert.equal(outgoing.has('authorization'), false)
  assert.equal(outgoing.has('cookie'), false)
  return response.json()
}

test('built-in previews prefer Open Graph text and ignore images and alternate destinations', async (t) => {
  const result = await preview(
    t,
    `<!doctype html><head>
    <title>Fallback</title>
    <meta name="description" content="Fallback description">
    <meta property="og:title" content="Hours &amp; directions">
    <meta content="Meet at the &#87;est desk." property="og:description">
    <meta property="og:site_name" content="Volunteer handbook">
    <meta property="og:image" content="https://images.example.org/map.jpg">
    <meta property="og:url" content="https://elsewhere.example.org/">
    <link rel="canonical" href="https://elsewhere.example.org/">
  </head>`,
  )
  assert.deepEqual(result, {
    'og:title': 'Hours & directions',
    'og:description': 'Meet at the West desk.',
    'og:site_name': 'Volunteer handbook',
  })
})

test('built-in previews fall back to the HTML title and meta description', async (t) => {
  const result = await preview(
    t,
    `<head>
    <title>Parking &amp; access</title>
    <meta name="description" content="Use the café entrance.">
  </head>`,
  )
  assert.deepEqual(result, {
    'og:title': 'Parking & access',
    'og:description': 'Use the café entrance.',
  })
})

test('split HTML, comments and script text cannot move the preview into the body', async (t) => {
  assert.deepEqual(
    await preview(t, [
      '<head><!-- </head> --><script>"</head>"</script><meta property="og:title" content="Café">',
      '</he',
      'ad><body><meta property="og:description" content="Ignore this"></body>',
    ]),
    { 'og:title': 'Café' },
  )
})

test('the HTML byte limit preserves earlier metadata if it splits a UTF-8 character', async (t) => {
  const head = '<head><title>Café</title>'
  const padding = ' '.repeat(128 * 1024 - Buffer.byteLength(head) - 1)
  assert.deepEqual(await preview(t, head + padding + 'é</head>'), { 'og:title': 'Café' })
})

test('an incomplete UTF-8 sequence at actual EOF still rejects the page', async (t) => {
  const head = Buffer.from('<head><title>Café</title>é')
  assert.deepEqual(await preview(t, head.subarray(0, -1)), {})
})

const title = '<meta property="og:title" content="Ignore this">'
for (const [name, html, options] of [
  [
    'compressed responses',
    '<head>' + title + '</head>',
    { headers: { 'content-encoding': 'gzip' } },
  ],
  [
    'other encodings',
    '<head>' + title + '</head>',
    { headers: { 'content-type': 'text/html; charset=iso-8859-1' } },
  ],
  ['metadata in the body', '<head></head><body>' + title + '</body>'],
  ['metadata beyond the read limit', '<head>' + ' '.repeat(1024 * 1024) + title + '</head>'],
  [
    'non-HTML responses',
    '<head>' + title + '</head>',
    { headers: { 'content-type': 'text/plain' } },
  ],
  [
    'redirects',
    '<head>' + title + '</head>',
    { status: 302, headers: { location: 'https://elsewhere.example.org/' } },
  ],
]) {
  test('built-in previews ignore ' + name, async (t) => {
    assert.deepEqual(await preview(t, html, options), {})
  })
}
