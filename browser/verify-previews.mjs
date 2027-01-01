import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { startWithEnv } from '../test/launcher.mjs'

const { chromium, expect } = createRequire(join(process.env.MIEWEB_UI_PATH, 'package.json'))(
  '@playwright/test',
)

test('installed SuperChat resolves public pages through its own Matrix server and hides private links', async (t) => {
  const fixture = new URL('../test/fixtures/preview-page.mjs', import.meta.url)
  const server = await startWithEnv(
    t,
    { NODE_OPTIONS: '--import=' + fixture.href },
    '--anon',
    '--temporary',
    '--port',
    '0',
    '--link-previews',
  )
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  })
  const external = []
  const lookups = []
  const thumbnails = []
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== server.origin) {
      external.push(url.hostname)
      return route.abort()
    }
    if (url.pathname === '/_matrix/client/v1/media/preview_url')
      lookups.push(url.searchParams.get('url'))
    if (url.pathname.startsWith('/_matrix/client/v1/media/thumbnail/'))
      thumbnails.push(url.pathname)
    return route.continue()
  })
  await page.goto(server.origin)
  const notice = page.getByText('Link previews contact websites from this server.')
  await expect(notice).toBeVisible()
  await page.getByLabel('Display name').fill('Sam')
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('Join room').click()
  await expect(page.getByText('Connected', { exact: true })).toBeVisible()
  async function send(body) {
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill(body)
    await button('Send message').click()
    await expect(page.getByRole('article').last()).toContainText(body)
  }
  const url = 'https://docs.example.org/arrival'
  await send('Here’s the guide for Saturday. ' + url)
  const card = page.locator('[data-slot=superchat-link-preview]')
  await expect(card).toContainText('Saturday clinic arrival guide')
  await expect(card).toHaveAttribute('href', url)
  await expect(notice).toBeVisible()
  const bubble = await page.locator('[data-slot=superchat-bubble]').boundingBox()
  const box = await card.boundingBox()
  assert.ok(Math.abs(bubble.x + bubble.width - box.x - box.width) < 1)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
  if (process.env.MATRIX_CHAT_EVIDENCE)
    await page.screenshot({ path: join(process.env.MATRIX_CHAT_EVIDENCE, 'link-preview.png') })
  await button('Edit message').click()
  await page
    .getByRole('dialog')
    .getByRole('textbox')
    .fill('Private https://docs.example.org/arrival#invite=example')
  await button('Save edit').click()
  await expect(page.getByRole('article').last()).toContainText('#invite=example')
  await expect(card).toHaveCount(0)
  await send('https://docs.example.org/arrival?ticket=example')
  await send('https://127.0.0.1/private')
  await expect(page.getByRole('article')).toHaveCount(3)
  assert.deepEqual(lookups, [url])
  assert.deepEqual(thumbnails, [])

  const mode = page.getByRole('combobox', { name: 'Link preview' })
  const input = page.getByRole('textbox', { name: 'Message', exact: true })
  for (const choice of ['url', 'image', 'image']) {
    await input.fill(url)
    await expect(mode).toHaveValue('text')
    await mode.selectOption(choice)
    // The header room selector’s width cap must leave the composer select intact.
    await expect.poll(async () => (await mode.boundingBox())?.width).toBeGreaterThanOrEqual(90)
    await button('Send message').click()
    const row = page.getByRole('article').last()
    await expect(row).toContainText(url)
    if (choice === 'url') {
      await expect(row.getByRole('link')).toHaveCount(1)
      assert.deepEqual(lookups, [url])
      continue
    }
    const image = row.getByRole('img', { name: 'Volunteer badge' })
    await expect(image).toBeVisible()
    await expect(image).toHaveAttribute('src', /^blob:/)
    assert.equal(
      await image.evaluate(async (img) => {
        await img.decode()
        return img.naturalWidth
      }),
      640,
    )
  }
  await expect(page.getByRole('img', { name: 'Volunteer badge' })).toHaveCount(2)
  assert.deepEqual(lookups, [url, url, url])
  assert.equal(thumbnails.length, 2)
  assert.equal(new Set(thumbnails).size, 1)
  assert.deepEqual(external, [])
})
