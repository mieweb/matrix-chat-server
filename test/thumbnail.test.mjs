import assert from 'node:assert/strict'
import test from 'node:test'
import { PhotonImage } from '@cf-wasm/photon/node'
import { imageSize } from 'image-size'
import { thumbnail } from '../dist/thumbnail.js'

function fixture(width, height, type) {
  using image = new PhotonImage(new Uint8Array(width * height * 4), width, height)
  if (type === 'image/webp') return image.get_bytes_webp()
  if (type === 'image/jpeg') return image.get_bytes_jpeg(90)
  return image.get_bytes()
}

const render = (bytes, type = 'image/png') => thumbnail(bytes, type, new AbortController().signal)

test('thumbnails fit inside 640 × 360 without upscaling and composite transparency over white', async () => {
  for (const [type, w, h, width, height] of [
    ['image/png', 1200, 630, 640, 336],
    ['image/jpeg', 600, 900, 240, 360],
    ['image/webp', 64, 32, 64, 32],
  ]) {
    const result = await render(fixture(w, h, type), type)
    assert.equal(result.type, 'image/jpeg')
    assert.equal(result.width, width)
    assert.equal(result.height, height)
    assert.deepEqual(imageSize(result.bytes), { type: 'jpg', width, height })
    assert.ok(result.bytes.length <= 256 * 1024)
    if (type !== 'image/jpeg') {
      using decoded = PhotonImage.new_from_byteslice(result.bytes)
      assert.ok(decoded.get_raw_pixels().every((channel) => channel >= 250))
    }
  }
})

test('even a small JPEG is re-encoded without its source comments', async () => {
  const source = fixture(32, 16, 'image/jpeg')
  const note = Buffer.from('Private source comment')
  const input = Buffer.concat([
    source.subarray(0, 2),
    Buffer.from([0xff, 0xfe, 0, note.length + 2]),
    note,
    source.subarray(2),
  ])
  const result = await render(input, 'image/jpeg')
  assert.ok(!Buffer.from(result.bytes).includes(note))
})

test('thumbnails reject mismatched, unsupported, oversized and incomplete input', async () => {
  const png = fixture(8, 8)
  for (const [input, mime] of [
    [png, 'image/jpeg'],
    [png, 'image/gif'],
    [Buffer.from('<svg/>'), 'image/svg+xml'],
    [png.subarray(0, 12)],
    [new Uint8Array(2 * 1024 * 1024 + 1)],
    [fixture(4097, 1)],
    [fixture(2001, 2000)],
  ])
    assert.equal(await render(input, mime), null)
})

test('cancellation frees bounded worker capacity without waiting for another image', async () => {
  const png = fixture(8, 8)
  const controller = new AbortController()
  const active = () => thumbnail(png, 'image/png', controller.signal)
  const first = active()
  const second = active()
  assert.equal(await active(), null)
  controller.abort()
  assert.deepEqual(await Promise.all([first, second, active()]), [null, null, null])
  assert.ok(await render(png))
})

test('animation control headers exclude APNG and animated WebP even with a valid first frame', async () => {
  // Generated one-pixel, one-frame animations. Both decode as images with Photon.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACGFjVEwAAAABAAAAALQt6aAAAAAaZmNUTAAAAAAAAAABAAAAAQAAAAAAAAAAAAEAAAAAV+i1BgAAABBJREFUeAEBBQD6/wAKFB7/AaQBPLTkuCgAAAAASUVORK5CYII=',
    'base64',
  )
  const webp = Buffer.from(
    'UklGRlQAAABXRUJQVlA4WAoAAAACAAAAAAAAAAAAQU5JTQYAAAAAAAAAAABBTk1GKAAAAAAAAAAAAAAAAAAAAGQAAABWUDhMEAAAAC8AAAAQzVUgIgKlqH0VIgE=',
    'base64',
  )
  assert.equal(await render(png), null)
  assert.equal(await render(webp, 'image/webp'), null)
})
