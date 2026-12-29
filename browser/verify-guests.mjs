// Exercise the TLS listener over loopback. This is not a physical-device test.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { binary, folder, start } from '../test/launcher.mjs'

const { chromium, expect } = createRequire(join(process.env.MIEWEB_UI_PATH, 'package.json'))(
  '@playwright/test',
)
const button = (page, name) => page.getByRole('button', { name, exact: true })
const connected = (page) => expect(page.getByText('Connected', { exact: true })).toBeVisible()
const output = process.env.MATRIX_CHAT_EVIDENCE
async function capture(page, file) {
  if (!output) return
  await mkdir(output, { recursive: true })
  await page.screenshot({ path: join(output, file + '.png') })
}
async function register(page, name) {
  await page.getByLabel('Display name').fill(name)
  await button(page, 'Join room').click()
}
async function send(page, text) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(text)
  await button(page, 'Send message').click()
}

test(
  'one-use browser guest over pinned TLS, local terminal approval and independent sessions',
  { timeout: 90000 },
  async (t) => {
    const profile = folder(t)
    const flags = ['--anon', '--port', '0', '--data-dir', profile]
    const previous = await start(t, ...flags, '--room', 'archive')
    const privateRoom = (await previous.session({ name: 'Sam' })).room.id
    await previous.stop()
    const site = await start(t, ...flags, '--lan', '--address', '127.0.0.1', '--lan-port', '0')
    const guestOrigin = /^LAN URL\s+(https:\/\/127\.0\.0\.1:\d+)\//m.exec(site.output)?.[1]
    assert.ok(guestOrigin)
    const command = (...args) =>
      execFileSync(process.execPath, [binary, ...args, '--data-dir', profile], {
        encoding: 'utf8',
        timeout: 10000,
      })
    command('attach', '--name', 'Alex')
    command('talk', 'Coffee after standup?')
    const invitation = command('share')
      .split('\n')
      .find((line) => line.startsWith(guestOrigin + '/#invite='))
    assert.ok(invitation)
    const cert = new X509Certificate(readFileSync(join(profile, 'lan-127.0.0.1.pem')))
    const pin = createHash('sha256')
      .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
      .digest('base64')
    const browser = await chromium.launch({
      args: ['--ignore-certificate-errors-spki-list=' + pin],
    })
    t.after(() => browser.close())
    const errors = []
    async function participant(width, url) {
      const page = await browser.newPage({ viewport: { width, height: 844 } })
      page.setDefaultTimeout(10000)
      page.on('pageerror', (e) => errors.push(e.name))
      await page.route('**/*', (route) => {
        const request = new URL(route.request().url())
        if (request.origin === new URL(url).origin && !request.href.includes('#invite='))
          return route.continue()
        errors.push('unexpected origin or invitation on network')
        return route.abort()
      })
      await page.goto(url).catch(() => {
        throw new Error('Could not open chat over the selected listener')
      })
      return page
    }
    const host = await participant(1150, site.origin)
    await register(host, 'Sam')
    await connected(host)
    const guest = await participant(390, invitation)
    await expect(guest.getByText(/earlier messages/)).toBeVisible()
    assert.ok(guest.url() === guestOrigin + '/', 'Invitation removed from history')
    await capture(guest, 'guest-invitation')
    const grant = guest.waitForResponse(
      (response) => response.url() === guestOrigin + '/api/session',
    )
    await register(guest, 'Alex')
    await connected(guest)
    await expect(guest.getByRole('article')).toContainText('Coffee after standup?')
    // Membership is checked for every Matrix route, even with a valid device token.
    const { access_token, credential } = await (await grant).json()
    const status = await guest.evaluate(
      async ({ privateRoom, access_token }) =>
        (
          await fetch(
            '/_matrix/client/v3/rooms/' + encodeURIComponent(privateRoom) + '/messages?dir=f',
            { headers: { authorization: 'Bearer ' + access_token } },
          )
        ).status,
      { privateRoom, access_token },
    )
    assert.ok([403, 404].includes(status))
    await send(guest, 'Yes, I can join!')
    await expect(host.getByRole('article').last()).toContainText('Yes, I can join!')
    await send(host, 'Meet by the lobby.')
    await expect(guest.getByRole('article').last()).toContainText('Meet by the lobby.')
    await expect(button(guest, 'Edit message')).toHaveCount(1)
    await guest.reload()
    await connected(guest)
    await expect(guest.getByRole('article')).toHaveCount(3)
    await capture(guest, 'guest-chat')
    await button(guest, 'Room members').click()
    await expect(button(guest, 'Connect terminal')).toHaveCount(0)
    const replay = await participant(1010, invitation)
    await register(replay, 'Alex')
    await expect(replay.getByRole('alert')).toContainText('new link')
    await expect(replay.getByRole('article')).toHaveCount(0)
    const code = /[a-f0-9]{12}$/.exec(command('attach').trim())?.[0]
    assert.ok(code)
    await button(host, 'Room members').click()
    await button(host, 'Connect terminal').click()
    await host.getByLabel('One-time code').fill(code)
    await button(host, 'Approve terminal').click()
    await expect(host.getByText(/Approved. Return/)).toBeVisible()
    await button(host, 'Close members').click()
    command('talk', 'Sent from my terminal')
    await expect(host.getByRole('article').last()).toContainText('Sent from my terminal')
    await expect(button(host, 'Edit message')).toHaveCount(2)
    // The saved credential has expired. The previously unused invitation
    // must survive the failed resume so this visitor can explicitly join again.
    await guest.evaluate(async (credential) => {
      const result = await fetch('/api/logout', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
        body: '{}',
      })
      if (!result.ok) throw new Error('Unable to retire the guest session')
    }, credential)
    await guest.goto('about:blank')
    const fresh = command('share')
      .split('\n')
      .find((line) => line.startsWith(guestOrigin + '/#invite='))
    await guest.goto(fresh).catch(() => {
      throw new Error('Could not reopen the guest room')
    })
    await button(guest, 'Join room').click()
    await expect(guest.getByRole('alert')).toContainText('session ended')
    await register(guest, 'Alex')
    await connected(guest)
    await expect(button(guest, 'Edit message')).toHaveCount(0)
    // A browser guest has no independent homeserver. Disconnecting this host
    // stops reads. On return the new device credential still owns its reply.
    await send(guest, 'Back after restart')
    await expect(host.getByRole('article').last()).toContainText('Back after restart')
    // Probe through Chromium so the same certificate pin applies before,
    // during and after the outage. A cached response cannot prove liveness.
    const reachable = () =>
      guest.evaluate(async () => (await fetch('/api/info', { cache: 'no-store' })).ok)
    assert.equal(await reachable(), true)
    await site.stop()
    await assert.rejects(reachable(), /Failed to fetch/)
    await start(
      t,
      ...flags,
      '--lan',
      '--address',
      '127.0.0.1',
      '--lan-port',
      new URL(guestOrigin).port,
    )
    assert.equal(await reachable(), true)
    await guest.reload()
    await connected(guest)
    await expect(guest.getByRole('article').last()).toContainText('Back after restart')
    await expect(button(guest, 'Edit message')).toHaveCount(1)
    assert.deepEqual(errors, [])
  },
)
