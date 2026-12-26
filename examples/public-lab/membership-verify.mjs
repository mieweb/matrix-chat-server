// Exercise one disposable invitation through three independent browser sessions.
// Supply an output directory and optionally the Hono, Fastify and Meteor origins.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { names } from './engines.mjs'

const { chromium, expect: assertions } = createRequire(
  join(process.env.MIEWEB_UI_PATH, 'package.json'),
)('@playwright/test')
const expect = assertions.configure({ timeout: 60000 })
const [, , output, ...local] = process.argv
if (local.length) {
  assert.equal(local.length, names.length)
  for (const url of local) assert.match(url, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/)
}
const browser = await chromium.launch()
const button = (page, name) => page.getByRole('button', { name, exact: true })
const controls = (page) => page.locator('#membership')
let invitation,
  testRoom,
  phase = 'opening membership controls'
const failures = []
const original = new Map()

async function open(engine, actor) {
  const origin = local[names.indexOf(engine)] ?? 'https://superchat-' + engine + '.os.mieweb.org'
  const viewport = engine === 'meteor' ? { width: 390, height: 844 } : { width: 1290, height: 1050 }
  const page = await browser.newPage({ viewport })
  page.setDefaultTimeout(60000)
  page.on('pageerror', () => failures.push('browser error'))
  page.on('response', (r) => {
    if (r.status() >= 400) failures.push('HTTP ' + r.status())
  })
  await page.goto(origin + '/matrix/?as=' + actor + (invitation ?? ''), { waitUntil: 'commit' })
  const articles = page.getByRole('article')
  await expect(articles.first()).toContainText('medical emergency', { timeout: 310000 })
  original.set(page, await articles.allTextContents())
  invitation ??= new URL(page.url()).hash
  assert.match(invitation, /^#[a-f0-9]{32}\/![^/]+$/)
  assert.equal(new URL(page.url()).hash, invitation)
  await expect(page.getByRole('combobox', { name: 'Backend', exact: true })).toHaveValue(engine)
  await button(page, 'Chat tools').click()
  await button(page, 'Room membership').click()
  await expect(button(page, 'Create test room')).toBeEnabled()
  return page
}

async function action(page, label, stage) {
  phase = label
  const [response] = await Promise.all([
    page.waitForResponse((r) => {
      if (new URL(r.url()).pathname !== '/matrix/api/network') return false
      const { membership } = r.request().postDataJSON()
      return membership && membership !== 'status'
    }),
    button(page, label).click(),
  ])
  assert.equal(response.status(), 200)
  const result = await response.json()
  assert.equal(result.stage, stage)
  testRoom ??= result.roomId
  assert.match(testRoom, /^![^/]+:/)
  assert.notEqual(testRoom, invitation.split('/')[1])
  assert.equal(result.roomId, testRoom)
  return result
}

async function capture(page, name) {
  if (!output) return
  await controls(page).evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
  const body = await page.locator('body').innerText()
  assert.ok(!body.includes(invitation.slice(1, 33)))
  assert.doesNotMatch(body, /access_token|authorization:|Bearer /i)
  assert.ok(await controls(page).evaluate((el) => el.scrollWidth <= el.clientWidth))
  await page.mouse.move(0, 0)
  await page.evaluate(() => document.activeElement?.blur())
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' })
}

try {
  if (output) await mkdir(output, { recursive: true })
  const alex = await open('fastify', 'alex')
  const [jordan, sam] = await Promise.all([open('hono', 'jordan'), open('meteor', 'sam')])
  const all = [alex, jordan, sam]
  async function check(text) {
    await Promise.all(
      all.map(async (page) => {
        await expect(controls(page).getByRole('status')).toContainText(text)
        await expect(controls(page).locator('bdi')).toHaveText(testRoom)
      }),
    )
  }
  await action(alex, 'Create test room', 'created')
  await check('Alex created')
  await action(alex, 'Invite Sam', 'invited')
  await check('Alex invited')
  await capture(sam, 'membership-invited-phone')
  await action(sam, 'Join as Sam', 'joined')
  await check('Sam joined')
  await capture(jordan, 'membership-joined')
  await action(sam, 'Leave as Sam', 'left')
  await check('Sam left')
  await action(alex, 'Invite Sam', 'invited')
  await check('Alex invited')
  await action(sam, 'Join as Sam', 'joined')
  await check('Sam joined')
  await action(alex, 'Remove Sam', 'removed')
  await check('Sam can no longer read')
  await capture(sam, 'membership-removed-phone')
  await capture(alex, 'membership-removed')
  console.log(
    'Fastify created the test room. Meteor joined, left, rejoined and reported revoked access. Hono saw each membership change.',
  )
  await action(alex, 'Invite Sam', 'invited')
  await check('Alex invited')
  await action(sam, 'Join as Sam', 'joined')
  await check('Sam joined')
  const { outcome } = await action(jordan, 'Run leave and removal together', 'resolved')
  assert.ok(['kick', 'leave'].includes(outcome))
  await check(
    'Fastify and Hono agreed on ' + (outcome === 'kick' ? 'Alex’s removal' : 'Sam’s departure'),
  )
  for (const page of all)
    await expect(controls(page).getByRole('status')).toContainText('Meteor denied Sam access')
  await capture(jordan, 'membership-resolved')
  await capture(sam, 'membership-resolved-phone')
  console.log(
    'Concurrent leave and removal resolved to',
    outcome,
    'in each browser. Meteor denied Sam access.',
  )
  phase = 'checking the original conversation'
  for (const page of all) {
    await button(page, 'Close tools').click()
    assert.deepEqual(await page.getByRole('article').allTextContents(), original.get(page))
  }
  assert.deepEqual(failures, [])
  console.log('The sample chat remained unchanged on all three servers. No browser or HTTP errors.')
} catch (error) {
  const line = /membership-verify[.]mjs:(\d+)/.exec(error.stack)?.[1] ?? 'unknown'
  console.error('Failed during', phase, 'at line', line, failures.join(', ') || 'no HTTP failures')
  process.exitCode = 1
} finally {
  await browser.close()
}
