// Two real launcher processes and two isolated browsers, all on loopback.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { binary, folder, start } from '../test/launcher.mjs'

const { chromium, expect } = createRequire(join(process.env.MIEWEB_UI_PATH, 'package.json'))(
  '@playwright/test',
)
const button = (page, name) => page.getByRole('button', { name, exact: true })
const rows = (page) => page.getByRole('article')
const connected = (page) => expect(page.getByText('Connected', { exact: true })).toBeVisible()
async function capture(page, name) {
  const output = process.env.MATRIX_CHAT_EVIDENCE
  if (!output) return
  await mkdir(output, { recursive: true })
  await page.mouse.move(0, 0)
  await page.screenshot({ path: join(output, 'paired-' + name + '.png') })
}
async function send(page, text) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(text)
  await button(page, 'Send message').click()
  await expect(rows(page).last()).toContainText(text)
}

async function installation(t, browser, name, width) {
  const profile = folder(t)
  const launch = (local = '0', peer = '0') =>
    start(
      t,
      '--anon',
      '--data-dir',
      profile,
      '--peer-only',
      '--address',
      '127.0.0.1',
      '--port',
      local,
      '--lan-port',
      peer,
    )
  let server = await launch()
  function run(action, input) {
    return execFileSync(process.execPath, [binary, action, '--data-dir', profile], {
      input: input ? input + '\n' : '',
      encoding: 'utf8',
      timeout: 20000,
    }).trim()
  }
  const page = await browser.newPage({ viewport: { width, height: 890 } })
  page.setDefaultTimeout(15000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.name))
  await page.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === server.origin) return route.continue()
    errors.push('Unexpected external browser request')
    return route.abort()
  })
  await page.goto(server.origin)
  await page.getByLabel('Display name').fill(name)
  await button(page, 'Join room').click()
  await connected(page)
  await send(page, 'Device-only note from ' + name)
  const code = /[a-f0-9]{12}$/.exec(run('attach'))?.[0]
  assert.ok(code)
  await button(page, 'Room members').click()
  await button(page, 'Connect terminal').click()
  await page.getByLabel('One-time code').fill(code)
  await button(page, 'Approve terminal').click()
  await expect(page.getByText(/Approved. Return/)).toBeVisible()
  await button(page, 'Close members').click()
  let token
  return {
    page,
    errors,
    command(action, input) {
      // Keep offer and answer codes out of argv, logs and assertion output.
      try {
        return JSON.parse(run(action, input))
      } catch {
        throw new Error('Pairing command failed: ' + action)
      }
    },
    async open(roomId) {
      const grant = page.waitForResponse((r) => r.url() === server.origin + '/api/session')
      await page.goto(server.origin)
      token = (await (await grant).json()).access_token
      await connected(page)
      await expect(rows(page).first()).toContainText('Device-only note from ' + name)
      await page.getByRole('combobox', { name: 'Room' }).selectOption(roomId)
      await expect(page.getByText('Local server connected', { exact: true })).toBeVisible()
      await expect(rows(page).filter({ hasText: 'Device-only note' })).toHaveCount(0)
    },
    async history(roomId) {
      const url =
        server.origin +
        '/_matrix/client/v3/rooms/' +
        encodeURIComponent(roomId) +
        '/messages?dir=f&limit=100'
      const response = await page.request.get(url, {
        headers: { authorization: 'Bearer ' + token },
      })
      assert.equal(response.status(), 200)
      return (await response.json()).chunk
        .filter((e) => e.state_key === undefined)
        .map((e) => e.event_id)
        .sort()
    },
    async restart() {
      const port = new URL(server.origin).port
      const peer = /https:\/\/127\.0\.0\.1:(\d+)/.exec(server.output)?.[1]
      assert.ok(peer)
      await page.goto('about:blank')
      await server.stop()
      server = await launch(port, peer)
    },
  }
}

test(
  'paired SuperChat browsers preserve reply context across a split and restart',
  { timeout: 150000 },
  async (t) => {
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const host = await installation(t, browser, 'Alex', 1160)
    const guest = await installation(t, browser, 'Sam', 390)
    const a = host.page,
      b = guest.page
    const offer = host.command('pair')
    const answer = guest.command('connect', offer.code)
    const accepted = host.command('accept', answer.code)
    assert.ok(answer.fingerprint && answer.fingerprint === accepted.fingerprint)
    assert.equal(offer.roomId, accepted.roomId)
    guest.command('approve', answer.fingerprint)
    host.command('approve', accepted.fingerprint)
    const roomId = offer.roomId
    async function reconnect() {
      for (const client of [guest, host]) client.command('retry')
      for (const client of [guest, host]) {
        const status = client.command('status')
        assert.equal(status.state, 'linked')
        assert.equal(status.roomId, roomId)
        assert.equal(status.pending, 0)
      }
    }
    await reconnect()
    await Promise.all([host.open(roomId), guest.open(roomId)])
    await send(a, 'Coffee after standup?')
    await expect(rows(b).first()).toContainText('Coffee after standup?')
    await send(b, 'Count me in!')
    await send(b, 'I’ll bring the mugs.')
    await expect(rows(a)).toHaveCount(3)
    assert.equal(guest.command('pause').state, 'paused')
    await button(a, 'Edit message').click()
    await a.getByRole('dialog').getByRole('textbox').fill('Can you cover my weekend shift?')
    await button(a, 'Save edit').click()
    await expect(rows(a).first()).toContainText('weekend shift')
    await expect(rows(b).first()).toContainText('Coffee after standup?')
    await send(b, 'See you in the break room.')
    await expect(rows(a)).toHaveCount(3)
    assert.ok(guest.command('status').pending > 0)
    await capture(b, 'isolated')
    guest.command('resume')
    await reconnect()
    for (const page of [a, b]) {
      await expect(rows(page).first()).toContainText('weekend shift')
      await expect(rows(page).filter({ hasText: 'Needs review' })).toHaveCount(3)
    }
    await expect(button(a, 'Reconfirm')).toHaveCount(0)
    await expect(button(b, 'Reconfirm all (3)')).toBeVisible()
    await capture(b, 'review')
    await send(b, 'I can’t work this weekend.')
    await expect(rows(a)).toHaveCount(5)
    await expect(rows(a).last()).not.toContainText('Needs review')
    await button(b, 'Reconfirm').first().click()
    await expect(rows(a).filter({ hasText: 'Reconfirmed' })).toHaveCount(1)
    await button(b, 'Reconfirm all (2)').click()
    await expect(rows(a).filter({ hasText: 'Reconfirmed' })).toHaveCount(3)
    await a.getByRole('button', { name: /Edited/ }).click()
    await expect(a.getByRole('complementary')).toContainText('Coffee after standup?')
    await capture(a, 'history')
    const ids = await host.history(roomId)
    assert.equal(ids.length, 8)
    assert.deepEqual(await guest.history(roomId), ids)
    await Promise.all([host.restart(), guest.restart()])
    await reconnect()
    for (const client of [host, guest]) {
      await client.open(roomId)
      await expect(rows(client.page)).toHaveCount(5)
      await expect(rows(client.page).filter({ hasText: 'Reconfirmed' })).toHaveCount(3)
      await expect(rows(client.page).last()).not.toContainText('Reconfirmed')
      assert.deepEqual(await client.history(roomId), ids)
      assert.deepEqual(client.errors, [])
    }
  },
)
