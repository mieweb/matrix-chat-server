// Use an installed CLI with MATRIX_CHAT_BINARY. No public network is needed.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { folder, start } from '../test/launcher.mjs'

const { chromium, expect } = createRequire(join(process.env.MIEWEB_UI_PATH, 'package.json'))(
  '@playwright/test',
)
const button = (page, name) => page.getByRole('button', { name, exact: true })
const output = process.env.MATRIX_CHAT_EVIDENCE
async function capture(page, file) {
  if (!output) return
  await mkdir(output, { recursive: true })
  await page.mouse.move(0, 0)
  await page.screenshot({ path: join(output, file + '.png') })
}

test(
  'two offline browser profiles retain their own revisions and confirmations across restart',
  { timeout: 90000 },
  async (t) => {
    const flags = ['--anon', '--data-dir', folder(t), '--room', 'engineering', '--port']
    const first = await start(t, ...flags, '0')
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const errors = []
    async function joinRoom(width) {
      const page = await browser.newPage({ viewport: { width, height: 844 } })
      page.setDefaultTimeout(10000)
      page.on('pageerror', (e) => errors.push(e.name))
      await page.route('**/*', (route) => {
        if (new URL(route.request().url()).origin === first.origin) return route.continue()
        errors.push('external request')
        return route.abort()
      })
      await page.goto(first.origin)
      await expect(page.getByLabel('Display name')).toBeVisible()
      if (width > 500) await capture(page, 'join')
      await page.getByLabel('Display name').fill('Alex')
      await button(page, 'Join room').click()
      await expect(page.getByText('Connected', { exact: true })).toBeVisible()
      return page
    }
    const alice = await joinRoom(1170)
    await capture(alice, 'room')
    const bob = await joinRoom(390)
    const rows = (page) => page.getByRole('article')
    const send = async (page, text) => {
      await page.getByRole('textbox', { name: 'Message', exact: true }).fill(text)
      await button(page, 'Send message').click()
      for (const view of [alice, bob]) await expect(rows(view).last()).toContainText(text)
    }
    await send(alice, 'Want to grab coffee after standup?')
    await send(bob, 'Absolutely, I’m in!')
    await send(bob, 'I’ll bring the mugs.')
    await expect(button(alice, 'Edit message')).toHaveCount(1)
    await expect(button(bob, 'Edit message')).toHaveCount(2)
    await button(alice, 'Edit message').click()
    await alice.getByRole('dialog').getByRole('textbox').fill('Can you take my shift on Saturday?')
    await button(alice, 'Save edit').click()
    await expect(rows(bob).first()).toContainText('Saturday')
    await expect(button(bob, 'Reconfirm all (2)')).toBeVisible()
    await expect(button(alice, 'Reconfirm')).toHaveCount(0)
    await expect(button(bob, 'Reconfirm')).toHaveCount(2)
    for (const row of await rows(bob).all()) await expect(row).toBeInViewport({ ratio: 1 })
    const meta = await rows(bob)
      .last()
      .locator('[data-slot="superchat-message-meta"]')
      .boundingBox()
    const action = await button(bob, 'Reconfirm').last().boundingBox()
    assert.ok(Math.abs(meta.y - action.y) < 12, 'Reconfirm stays next to the byline on a phone')
    await capture(bob, 'review-phone')
    assert.equal(await bob.evaluate(() => document.documentElement.scrollWidth), 390)
    await alice.getByRole('button', { name: /Edited/ }).click()
    const history = alice.getByRole('complementary', { name: 'Revision history' })
    await expect(history).toContainText('Want to grab coffee')
    const timestamps = () =>
      history.locator('time').evaluateAll((times) => times.map((time) => time.dateTime))
    const before = await timestamps()
    assert.equal(before.length, 2)
    assert.ok(Date.parse(before[1]) > Date.parse(before[0]))
    await capture(alice, 'history')
    await button(bob, 'Reconfirm all (2)').click()
    await expect(rows(alice).filter({ hasText: 'Reconfirmed' })).toHaveCount(2)
    await first.stop()
    const next = await start(t, ...flags, new URL(first.origin).port)
    assert.equal(first.origin, next.origin)
    for (const page of [alice, bob]) {
      await page.reload()
      await expect(rows(page).first()).toContainText('Saturday')
      await expect(rows(page).filter({ hasText: 'Reconfirmed' })).toHaveCount(2)
    }
    await expect(button(bob, 'Edit message')).toHaveCount(2)
    await alice.getByRole('button', { name: /Edited/ }).click()
    await expect(history).toContainText('Want to grab coffee')
    assert.deepEqual(await timestamps(), before)
    await capture(alice, 'restored')
    await button(bob, 'Room members').click()
    bob.once('dialog', (d) => d.accept())
    await button(bob, 'Sign out').click()
    await expect(bob.getByLabel('Display name')).toBeVisible()
    assert.deepEqual(errors, [])
  },
)
