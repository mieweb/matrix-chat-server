import assert from 'node:assert/strict'
import test from 'node:test'
import { nativePreviewResolver } from '@mieweb/matrix-chat-server/preview-link'

const url = 'https://www.enterprisehealth.com'
test('a native bridge receives only approved preview requests and returns local image bytes', async () => {
  const calls = []
  const { signal } = new AbortController()
  const resolve = nativePreviewResolver(async (request, current) => {
    assert.equal(signal, current)
    calls.push(request)
    return { title: 'Enterprise Health', thumbnailJpegBase64: '/9j/2Q==', imageAlt: 'Logo' }
  })
  for (const link of [url + '#invite', url + '?token', 'https://localhost/'])
    assert.equal(await resolve(link, { mode: 'image', signal }), null)
  assert.equal(await resolve(url, { mode: 'url', signal }), null)
  const text = await resolve(url, { mode: 'text', signal })
  assert.equal(text.title, 'Enterprise Health')
  assert.equal(text.image, undefined)
  const image = await resolve(url, { mode: 'image', signal })
  assert.equal(image.image.type, 'image/jpeg')
  assert.equal(image.imageAlt, 'Logo')
  assert.deepEqual(
    new Uint8Array(await image.image.arrayBuffer()),
    Uint8Array.of(255, 216, 255, 217),
  )
  assert.deepEqual(calls, [
    { url, mode: 'text' },
    { url, mode: 'image' },
  ])
})

test('invalid, oversized or late native thumbnails cannot replace current content', async () => {
  const controller = new AbortController()
  const context = { mode: 'image', signal: controller.signal }
  for (const value of [
    'https://example.org/tracker',
    '!!!!',
    'YWJj',
    '/9j/' + 'A'.repeat(350000),
  ]) {
    const resolve = nativePreviewResolver(async () => ({
      title: 'Clinic',
      thumbnailJpegBase64: value,
    }))
    assert.equal((await resolve(url, context)).image, undefined)
  }
  const resolve = nativePreviewResolver(async () => {
    controller.abort()
    return { title: 'Too late' }
  })
  assert.equal(await resolve(url, context), null)
})
