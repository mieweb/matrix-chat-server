// Only the test child imports this fixture. Exercise the installed parser,
// Matrix authorization and UI without contacting the sample domains.
import assert from 'node:assert/strict'
import https from 'node:https'
import { Readable, Writable } from 'node:stream'
import { PhotonImage } from '@cf-wasm/photon/node'

const photo = 'https://images.example.org/badge.png'
const html = Buffer.from(`<!doctype html><head>
  <meta property="og:site_name" content="Volunteer handbook">
  <meta property="og:title" content="Saturday clinic arrival guide">
  <meta property="og:description" content="Pick up your badge at the welcome desk before the 8 AM briefing.">
  <meta property="og:image" content="${photo}">
  <meta property="og:image:alt" content="Volunteer badge">
  <meta property="og:url" content="https://elsewhere.example.org/">
  </head>`)
let images = 0

https.request = (url, options, onResponse) => {
  const image = url.href === photo
  if (!image) assert.equal(url.href, 'https://docs.example.org/arrival')
  assert.ok(!options.headers.authorization && !options.headers.cookie)
  return new Writable({
    final(done) {
      using source = new PhotonImage(new Uint8Array(800 * 400 * 4), 800, 400)
      const page = Readable.from([image ? Buffer.from(source.get_bytes()) : html])
      // Repeated lookups must reuse the original thumbnail.
      page.statusCode = image && ++images > 1 ? 404 : 200
      page.headers = { 'content-type': image ? 'image/png' : 'text/html; charset=utf-8' }
      onResponse(page)
      done()
    },
  })
}
