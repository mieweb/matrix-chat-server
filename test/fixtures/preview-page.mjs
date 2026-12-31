// Only the test child imports this fixture. Exercise the installed parser,
// Matrix authorization and UI without contacting the sample domains.
import assert from 'node:assert/strict'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { Readable, Writable } from 'node:stream'

https.request = (url, options, onResponse) => {
  assert.equal(url.href, 'https://docs.example.org/arrival')
  assert.ok(!options.headers.authorization && !options.headers.cookie)
  return new Writable({
    final(done) {
      const page = Readable.from([
        Buffer.from(`<!doctype html><head>
        <meta property="og:site_name" content="Volunteer handbook">
        <meta property="og:title" content="Saturday clinic arrival guide">
        <meta property="og:description" content="Pick up your badge at the welcome desk before the 8 AM briefing.">
        <meta property="og:image" content="https://images.example.org/badge.jpg">
        <meta property="og:url" content="https://elsewhere.example.org/">
        </head>`),
      ])
      page.statusCode = 200
      page.headers = { 'content-type': 'text/html; charset=utf-8' }
      onResponse(page)
      done()
    },
  })
}
syncBuiltinESMExports()
