import assert from 'node:assert/strict'
import { createHash, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { folder, start } from '../test/launcher.mjs'

const { chromium } = createRequire(join(process.env.MIEWEB_UI_PATH, 'package.json'))(
  '@playwright/test',
)
const expected = {
  'og:title': 'SuperChat on mxchat',
  'og:site_name': 'mxchat',
  'og:type': 'website',
  'og:description':
    'Chat across Matrix servers, see what changed in an edited message and reconfirm your replies.',
  'og:url': 'https://github.com/mieweb/mxchat',
  'og:image':
    'https://raw.githubusercontent.com/mieweb/mxchat/3f572675cd8d74c35ff401aa57dbbc3decd06443/assets/matrix-chat-server.webp',
  'og:image:alt':
    'Matrix Chat Server banner showing two computers exchanging a message across a lake.',
}

test('host and guest landing pages share only public project metadata before JavaScript runs', async (t) => {
  const profile = folder(t)
  const flags = ['--anon', '--room', 'private-room', '--port', '0', '--data-dir', profile]
  const site = await start(t, ...flags, '--lan', '--address', '127.0.0.1', '--lan-port', '0')
  const guest = /^LAN URL\s+(https:\/\/127\.0\.0\.1:\d+)\//m.exec(site.output)?.[1]
  assert.ok(guest)
  const cert = new X509Certificate(readFileSync(join(profile, 'lan-127.0.0.1.pem')))
  const pin = createHash('sha256')
    .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64')
  const browser = await chromium.launch({ args: ['--ignore-certificate-errors-spki-list=' + pin] })
  t.after(() => browser.close())

  for (const origin of [site.origin, guest]) {
    const page = await browser.newPage({ javaScriptEnabled: false })
    // Read the document like a crawler. Never fetch the image or any subresource.
    await page.route('**/*', (route) => {
      const request = route.request()
      return request.resourceType() === 'document' && new URL(request.url()).origin === origin
        ? route.continue()
        : route.abort()
    })
    const response = await page
      .goto(origin + '/?room=dummy-room&name=dummy-user#invite=dummy-token')
      .catch(() => {
        throw new Error('Unable to load the chat landing page')
      })
    assert.equal(response.status(), 200)
    const html = await response.text()
    assert.ok(
      !/dummy-room|dummy-user|dummy-token|private-room|127\.0\.0\.1/.test(html),
      'Reflected invitation details',
    )
    const tags = await page
      .locator('head meta[property^="og:"]')
      .evaluateAll((elements) => elements.map((tag) => [tag.getAttribute('property'), tag.content]))
    assert.equal(tags.length, Object.keys(expected).length)
    // Do not print the page metadata if a regression exposes private values.
    assert.ok(
      isDeepStrictEqual(Object.fromEntries(tags), expected),
      'Unexpected Open Graph metadata',
    )
  }
})
