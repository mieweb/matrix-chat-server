// Use one fresh workspace. The optional origins are three local lab listeners
// in Hono, Fastify, Meteor order. Never print room links, requests or errors.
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
const origin = (engine) =>
  local[names.indexOf(engine)] ?? 'https://superchat-' + engine + '.os.mieweb.org'
const button = (p, name) => p.getByRole('button', { name, exact: true })
const question = (p) => p.getByRole('article').first()
const message = (p, text) => p.getByRole('article').filter({ hasText: text })
const answer = (p) => message(p, 'Absolutely, I’m in!')
const alert = (p) => p.locator('.d-network-alert')
const viewport = { width: 1290, height: 1050 }
const browser = await chromium.launch()
const failures = []
let phase = 'opening one shared native workspace'
let invitation, alex, restore

async function open(engine, actor) {
  const page = await browser.newPage({ viewport })
  page.setDefaultTimeout(60000)
  page.on('pageerror', () => failures.push('browser error'))
  page.on('response', (r) => {
    if (r.status() >= 400) failures.push('HTTP ' + r.status())
  })
  await page.goto(origin(engine) + '/matrix/?as=' + actor + (invitation ?? ''), {
    waitUntil: 'commit',
  })
  await expect(question(page)).toContainText('medical emergency', {
    timeout: invitation ? 120000 : 310000,
  })
  await expect(page.locator('.d-brand small')).toHaveText('Native Matrix')
  await expect(page.getByRole('combobox', { name: 'Backend', exact: true })).toHaveValue(engine)
  const picker = page.getByRole('combobox', { name: 'Act as' })
  await expect(picker).toHaveValue(actor)
  assert.ok((await picker.getAttribute('title')).includes(':' + engine + '.native.test:'))
  invitation ??= new URL(page.url()).hash
  assert.match(invitation, /^#[a-f0-9]{32}\/![^/]+$/)
  assert.equal(new URL(page.url()).hash, invitation)
  return page
}

async function capture(page, name) {
  if (!output) return
  const body = await page.locator('body').innerText()
  assert.ok(!body.includes(invitation.slice(1, 33)))
  assert.doesNotMatch(body, /access_token|authorization:|Bearer /i)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  // Sending scrolls the newest reply to the top. Include the question and
  // its original replies in the comparison screenshots.
  if (!(await page.getByRole('dialog').count())) {
    await question(page).evaluate((el) =>
      el.scrollIntoView({ block: 'start', behavior: 'instant' }),
    )
    await expect(question(page)).toBeInViewport()
  }
  await page.mouse.move(0, 0)
  await page.evaluate(() => document.activeElement?.blur())
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' })
}

async function edit(text) {
  await button(question(alex), 'Edit message').click()
  await alex.getByRole('dialog').getByRole('textbox').fill(text)
  await button(alex, 'Save edit').click()
  await expect(question(alex)).toContainText(text)
}
async function send(page, text) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(text)
  await button(page, 'Send message').click()
  await expect(message(page, text)).toHaveCount(1)
}
async function network(page) {
  await button(page, 'Chat tools').click()
  const toggle = button(page, 'Network simulation')
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
}
async function change(page, label, mode) {
  restore = true
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === '/matrix/api/network' &&
        r.request().postDataJSON().mode === mode,
    ),
    button(page, label).click(),
  ])
  assert.equal(response.status(), 200)
  assert.equal((await response.json()).mode, mode)
  restore = mode !== 'connected'
  await button(page, 'Close tools').click()
}
async function api(action, fields = {}) {
  const [space, roomId] = invitation.slice(1).split('/')
  const response = await alex.request.post(origin('fastify') + '/matrix/api/' + action, {
    data: { space, roomId, ...fields },
    maxRedirects: 0,
  })
  assert.equal(response.status(), 200)
  return response.json()
}
async function compare(matches, screenshot) {
  await button(alex, 'Chat tools').click()
  const [response] = await Promise.all([
    alex.waitForResponse((r) => new URL(r.url()).pathname === '/matrix/api/compare'),
    button(alex, 'Compare all').click(),
  ])
  assert.equal(response.status(), 200)
  const { results } = await response.json()
  assert.equal(results.length, 3)
  for (const name of names) {
    const peer = results.find((r) => r.engine === name)
    assert.equal(peer.implementation, 'typescript')
    assert.equal(peer.match, matches.includes(name))
    const row = alex.getByRole('dialog').getByRole('listitem').filter({ hasText: peer.serverName })
    await expect(row).toContainText(peer.match ? 'Matches' : 'Different')
  }
  if (screenshot) await capture(alex, screenshot)
  await button(alex, 'Close tools').click()
}
async function inspect(page) {
  await button(page, 'Chat tools').click()
  await page.getByText('Inspector', { exact: true }).click()
  const data = JSON.parse(await page.getByLabel('Authorized messages').textContent())
  await button(page, 'Close tools').click()
  return data.messages
}

try {
  if (output) await mkdir(output, { recursive: true })
  alex = await open('fastify', 'alex')
  const [jordan, sam] = await Promise.all([open('hono', 'jordan'), open('meteor', 'sam')])
  const all = [alex, jordan, sam]
  // The sample already contains an edit. Establish a benign baseline seen by everyone.
  const coffee = 'Want to grab coffee at ten tomorrow?'
  const shift = 'Can you cover my entire shift tomorrow?'
  const car = 'I can pick you up at ten.'
  const decline = 'I already have the evening shift.'
  await edit(coffee)
  for (const page of all) await expect(question(page)).toContainText(coffee)
  await compare(names)
  const [before] = await inspect(sam)
  await network(alex)
  await expect(button(alex, 'Isolate Meteor')).toBeEnabled()
  await capture(alex, 'network-connected')

  phase = 'isolating Meteor with all three browsers online'
  await change(alex, 'Isolate Meteor', 'meteor')
  for (const page of all) await expect(alert(page)).toContainText('Meteor isolated')
  await edit(shift)
  await expect(question(jordan)).toContainText(shift)
  await expect(question(sam)).toContainText(coffee)
  await Promise.all([send(jordan, decline), button(answer(sam), 'Reconfirm').click()])
  await expect(answer(sam)).toContainText('Reconfirmed')
  await send(sam, car)
  await expect(message(alex, decline)).toHaveCount(1)
  await expect(message(sam, decline)).toHaveCount(0)
  await expect(message(sam, car)).not.toContainText('Needs review')
  for (const page of [alex, jordan]) {
    await expect(message(page, car)).toHaveCount(0)
    await expect(answer(page)).toContainText('Needs review')
  }
  await compare(['fastify', 'hono'], 'network-diverged')
  const isolated = await inspect(sam)
  assert.equal(isolated[0].metadata.revisionId, before.metadata.revisionId)
  await capture(sam, 'network-meteor')
  await capture(alex, 'network-fastify')
  console.log(
    'Meteor accepted a local reconfirmation and reply while Fastify and Hono exchanged an edit and reply.',
  )

  phase = 'observing queued deliveries and restoring from another host'
  await network(jordan)
  for (const name of names)
    await expect(jordan.locator('[data-engine="' + name + '"]')).toContainText(/[1-9]\d* queued/)
  await capture(jordan, 'network-queued')
  await jordan.setViewportSize({ width: 390, height: 844 })
  await jordan
    .locator('#simulation')
    .evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
  await expect(button(jordan, 'Restore network')).toBeInViewport()
  await capture(jordan, 'network-queued-phone')
  await change(jordan, 'Restore network', 'connected')
  for (const page of all) {
    await expect(alert(page)).toHaveCount(0)
    await expect(question(page)).toContainText(shift)
    await expect(message(page, decline)).toHaveCount(1)
    await expect(message(page, decline)).not.toContainText('Needs review')
    await expect(message(page, car)).toContainText('Needs review')
    await expect(answer(page)).toContainText('Needs review')
  }
  await compare(names)
  const healed = await inspect(sam)
  const pickup = healed.find((row) => row.text === car)
  assert.equal(pickup.id, isolated.find((row) => row.text === car).id)
  assert.equal(pickup.metadata.context[0].revision_id, before.metadata.revisionId)
  assert.equal(pickup.metadata.reviewedContext[0].revision_id, healed[0].metadata.revisionId)
  assert.equal(healed[0].revisions.at(-1).revisionId, before.metadata.revisionId)
  assert.deepEqual(healed[0].revisions.slice(0, -1), before.revisions)
  await capture(sam, 'network-review')
  // Reload the same link in a phone viewport. The restored history must
  // still point to the old revision even after the client cache is gone.
  await sam.setViewportSize({ width: 430, height: 932 })
  await sam.reload({ waitUntil: 'commit' })
  await expect(message(sam, car)).toContainText('Needs review')
  await expect(answer(sam)).toContainText('Needs review')
  await capture(sam, 'network-review-phone')

  phase = 'fresh confirmation of exactly the two replies against the new revision'
  await button(sam, 'Reconfirm all (2)').click()
  for (const page of all) {
    await expect(answer(page)).toContainText('Reconfirmed')
    await expect(message(page, car)).toContainText('Reconfirmed')
  }
  await compare(names, 'network-converged')
  await capture(sam, 'network-confirmed-phone')
  console.log(
    'All three histories matched. Both stale replies needed review, the post-edit reply stayed current and one new confirmation reached every host.',
  )

  phase = 'checking restored delivery queues'
  await expect
    .poll(async () => (await api('network')).hosts.map((s) => s.pending))
    .toEqual([0, 0, 0])
  await network(alex)
  await expect(button(alex, 'Isolate Meteor')).toBeEnabled()
  await capture(alex, 'network-restored')

  phase = 'recovering the last acknowledged edit without any queued delivery'
  const history = alex.locator('#simulation details')
  const lost = 'Can you cover both shifts next weekend?'
  await history.locator('summary').click()
  await change(alex, 'Simulate lost delivery', 'gap')
  await edit(lost)
  await expect(question(jordan)).toContainText(lost)
  await expect
    .poll(async () => {
      const status = await api('network')
      return status.missed && status.hosts.every((host) => host.pending === 0)
    })
    .toBe(true)
  await expect(question(sam)).toContainText(shift)
  await expect(answer(sam)).toContainText('Reconfirmed')
  await compare(['fastify', 'hono'], 'history-gap')
  await network(alex)
  await expect(history).toContainText('Meteor missed one delivery')
  await expect(button(alex, 'Repair history')).toBeDisabled()
  await expect(alex.locator('[data-engine="meteor"]')).toContainText('1 missed')
  await capture(alex, 'history-missed')
  await alex.setViewportSize({ width: 390, height: 844 })
  await alex
    .locator('#simulation')
    .evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
  await expect(button(alex, 'Restore network')).toBeInViewport()
  await expect(button(alex, 'Repair history')).toBeInViewport()
  await capture(alex, 'history-missed-phone')
  await alex.setViewportSize(viewport)
  await change(alex, 'Restore network', 'connected')
  await compare(['fastify', 'hono'])
  await network(alex)
  if (!(await history.evaluate((el) => el.open))) await history.locator('summary').click()
  await button(alex, 'Repair history').click()
  await expect(history).toContainText('Recovered 1 event.')
  await expect(question(sam)).toContainText(lost)
  await expect(answer(sam)).toContainText('Needs review')
  await expect(message(sam, car)).toContainText('Needs review')
  await capture(alex, 'history-recovered')
  await button(alex, 'Close tools').click()
  await compare(names, 'history-converged')
  assert.equal((await api('network', { repair: true })).recovered, 0)
  console.log(
    'Meteor recovered one missing edit with empty queues. Its older confirmations required review. A second check added no events.',
  )
  assert.deepEqual(failures, [])
  console.log('All three queues drained. No browser or HTTP errors.')
} catch (error) {
  const line = /network-verify[.]mjs:(\d+)/.exec(error.stack)?.[1] ?? 'unknown'
  console.error('Failed during', phase, 'at line', line, failures.join(', ') || 'no HTTP failures')
  process.exitCode = 1
} finally {
  if (restore)
    await api('network', { mode: 'connected' }).catch(() =>
      console.error('Automatic restore unavailable. The simulation will expire.'),
    )
  await browser.close()
}
