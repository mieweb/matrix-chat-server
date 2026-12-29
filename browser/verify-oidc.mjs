// Run against a packed install via MATRIX_CHAT_BINARY. Only the provider's
// interactive authorization screen is simulated in the browser.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { X509Certificate, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { binary, folder, startWithEnv } from '../test/launcher.mjs'
import { clientId, serveIssuer } from '../test/launcher-oidc-provider.mjs'

const { chromium, expect } = createRequire(join(process.env.MIEWEB_UI_PATH, 'package.json'))(
  '@playwright/test',
)
const output = process.env.MATRIX_CHAT_EVIDENCE

test(
  'OIDC browser sign-in, cookie handoff, message delivery and local sign-out',
  { timeout: 45000 },
  async (t) => {
    const dir = folder(t)
    const { ca, issuer, mock } = await serveIssuer(t, dir)
    const app = await startWithEnv(
      t,
      { NODE_EXTRA_CA_CERTS: ca },
      '--oidc',
      issuer,
      '--client-id',
      clientId,
      '--port',
      '0',
      '--lan',
      '--address',
      '127.0.0.1',
      '--lan-port',
      '0',
      '--data-dir',
      join(dir, 'chat'),
    )
    const cert = new X509Certificate(readFileSync(join(app.path, 'lan-127.0.0.1.pem')))
    const pin = createHash('sha256')
      .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
      .digest('base64')
    const browser = await chromium.launch({
      args: ['--ignore-certificate-errors-spki-list=' + pin],
    })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    const button = (name) => page.getByRole('button', { name, exact: true })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.name))
    const cancel = new Set([app.origin])
    function authorize(route, url, origin) {
      const callback = mock.authorize(url)
      assert.equal(callback.origin, origin)
      if (cancel.delete(origin)) {
        callback.searchParams.delete('code')
        callback.searchParams.set('error', 'access_denied')
        callback.searchParams.set('error_description', 'private provider details')
      }
      return route.fulfill({ status: 303, headers: { location: callback.href }, body: '' })
    }
    async function cancelSignIn(tab, origin) {
      const redirect = tab.waitForResponse(
        (r) => new URL(r.url()).pathname === '/api/oidc/callback',
      )
      await tab.getByRole('button', { name: 'Sign in', exact: true }).click()
      const response = await redirect
      assert.equal(response.status(), 303)
      assert.equal(response.headers().location, '/#sign-in-failed')
      await expect(tab.getByRole('alert')).toContainText('Sign-in failed')
      assert.equal(tab.url(), origin + '/')
      await expect(tab.locator('body')).not.toContainText('private provider details')
    }
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.origin === app.origin) return route.continue()
      if (url.origin + url.pathname === mock.metadata.authorization_endpoint) {
        return authorize(route, url, app.origin)
      }
      errors.push('unexpected network request')
      return route.abort()
    })
    async function capture(name) {
      if (!output) return
      await mkdir(output, { recursive: true })
      await page.mouse.move(0, 0)
      await page.screenshot({ path: join(output, name + '.png') })
    }
    await page.goto(app.origin)
    await expect(button('Sign in')).toBeVisible()
    await capture('oidc-sign-in')
    await cancelSignIn(page, app.origin)
    await button('Sign in').click()
    await expect(page.getByText('Connected', { exact: true })).toBeVisible()
    assert.equal(page.url(), app.origin + '/')
    assert.equal(
      await page.evaluate(() => JSON.stringify(localStorage).includes('private-provider-token')),
      false,
    )
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Hello from OIDC')
    await button('Send message').click()
    await expect(page.getByRole('article')).toContainText('Hello from OIDC')
    await capture('oidc-room')
    await button('Room members').click()
    const run = (action) =>
      execFileSync(process.execPath, [binary, action, '--data-dir', app.path], { encoding: 'utf8' })
    const code = /[a-f0-9]{12}$/.exec(run('attach').trim())[0]
    await button('Connect terminal').click()
    await page.getByLabel('One-time code').fill(code)
    await button('Approve terminal').click()
    await expect(page.getByText(/Approved. Return/)).toBeVisible()
    const invitation = run('share')
      .split('\n')
      .find((line) => line.startsWith('https://'))
    const lan = new URL(invitation).origin
    const guest = await browser.newPage()
    await guest.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.origin === lan) return route.continue()
      if (url.origin + url.pathname === mock.metadata.authorization_endpoint) {
        if (url.href.includes(new URL(invitation).hash.slice(8)))
          throw new Error('Invitation leaked')
        return authorize(route, url, lan)
      }
      return route.abort()
    })
    await guest.goto(lan)
    await expect(guest.getByText(/Ask the host/)).toBeVisible()
    assert.equal(
      await guest.evaluate(
        async () =>
          (
            await fetch('/api/oidc/start', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ invite: 'a'.repeat(43) }),
            })
          ).status,
      ),
      403,
    )
    mock.claims.sub = 'visitor'
    await guest.goto('about:blank')
    await guest.goto(invitation).catch(() => {
      throw new Error('Unable to open guest invitation')
    })
    cancel.add(lan)
    await cancelSignIn(guest, lan)
    await expect(guest.getByRole('alert')).toContainText('Reopen your original invitation')
    await expect(guest.getByRole('button', { name: 'Sign in' })).toHaveCount(0)
    await guest.goto('about:blank')
    await guest.goto(invitation).catch(() => {
      throw new Error('Unable to reopen the original guest invitation')
    })
    await guest.getByRole('button', { name: 'Sign in' }).click()
    await expect(guest.getByRole('article')).toContainText('Hello from OIDC')
    await expect(guest.getByRole('button', { name: 'Edit message' })).toHaveCount(0)
    assert.equal(guest.url(), lan + '/')
    await button('Sign out').click()
    await expect(button('Sign in')).toBeVisible()
    assert.equal(mock.requests, 2)
    assert.deepEqual(errors, [])
    await app.stop()
  },
)

test('a rejected Matrix token renews once and a revoked launcher returns to Join', async (t) => {
  const app = await startWithEnv(t, {}, '--anon', '--data-dir', folder(t), '--port', '0')
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  let syncs = 0
  // Simulate one expired Matrix token while the real launcher credential is valid.
  await page.route('**/_matrix/client/v3/sync*', (route) => {
    if (!syncs++) return route.fulfill({ status: 401 })
    return route.continue()
  })
  const grants = []
  page.on('response', (response) => {
    if (response.url() === app.origin + '/api/session') grants.push(response.status())
  })
  await page.goto(app.origin)
  await page.getByLabel('Display name').fill('Sam')
  const join = page.getByRole('button', { name: 'Join room' })
  await join.click()
  await expect(page.getByText('Connected', { exact: true })).toBeVisible()
  assert.deepEqual(grants, [200, 200])
  // Revoke this device without navigating away or clearing its browser storage.
  const status = await page.evaluate(async () => {
    const credential = Object.entries(localStorage).find(([key]) => key.startsWith('superchat/'))[1]
    const response = await fetch('/api/logout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + credential },
      body: '{}',
    })
    return response.status
  })
  assert.equal(status, 200)
  await app.session({ name: 'Alex' }) // Wake any outstanding long poll with a membership change.
  await expect(page.getByRole('alert')).toContainText('session ended', { timeout: 15000 })
  assert.equal(grants.at(-1), 401)
  assert.equal(
    await page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('superchat/'))),
    false,
  )
  await page.getByLabel('Display name').fill('Sam')
  await join.click()
  await expect(page.getByText('Connected', { exact: true })).toBeVisible()
})
