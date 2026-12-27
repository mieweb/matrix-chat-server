// Use a new synthetic workspace. Never print the share fragment or request/response data.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const { chromium, expect: base } = createRequire(join(process.env.MIEWEB_UI_PATH, 'package.json'))(
  '@playwright/test',
)
const expect = base.configure({ timeout: 45000 })
const bridge = process.env.MATRIX_TEST_BRIDGE === '1'
const query = bridge ? '?transport=bridge' : ''
const transport = bridge ? 'bridge' : 'matrix'
const origin = new URL(process.argv[2]).origin
const output = process.argv[3]
const browser = await chromium.launch()
const article = (page, i) => page.getByRole('article').nth(i)
const button = (page, name) => page.getByRole('button', { name, exact: true })
const selector = (page, name) => page.getByRole('combobox', { name })
const connected = (page) => expect(page.getByText('Connected', { exact: true })).toBeVisible()
const viewport = { width: 1280, height: 960 }
const failures = []
let step = 'original lab and Matrix discovery'
try {
  const [sam, alex] = await Promise.all([0, 1].map(() => browser.newPage({ viewport })))
  for (const p of [sam, alex]) {
    p.setDefaultTimeout(120000)
    p.on('pageerror', () => failures.push('browser error'))
    p.on('response', (r) => {
      if (r.status() >= 400) failures.push(r.status())
    })
  }
  async function capture(name, size = viewport) {
    await sam.setViewportSize(size)
    await sam.mouse.move(0, 0)
    await sam.evaluate(() => document.activeElement?.blur())
    assert.equal(await sam.evaluate(() => document.documentElement.scrollWidth), size.width)
    if (output) {
      await mkdir(output, { recursive: true })
      await sam.screenshot({ path: join(output, name + '.png') })
    }
  }
  const get = (path) => sam.request.get(origin + path, { maxRedirects: 0 })
  const config = await get('/api/config')
  const versions = await get('/_matrix/client/versions')
  assert.equal(config.status(), 200)
  assert.equal(versions.status(), 200)
  assert.ok(Array.isArray((await versions.json()).versions))
  const { defaultEngine, databases } = await config.json()
  assert.ok(['hono', 'fastify', 'meteor'].includes(defaultEngine))

  step = 'open isolated coffee workspace'
  const requests = []
  const isOpen = (r) => new URL(r.url()).pathname === '/matrix/api/open'
  sam.on('request', (req) => {
    if (isOpen(req)) requests.push(req)
  })
  const [opening] = await Promise.all([
    sam.waitForResponse((r) => isOpen(r) && r.status() !== 202, { timeout: 310000 }),
    sam.goto(origin + '/matrix/' + query, { waitUntil: 'commit' }),
  ])
  assert.equal(opening.status(), 200)
  assert.deepEqual(requests[0].postDataJSON(), bridge ? { transport } : {})
  if (bridge) assert.equal(requests.length, 1)
  for (const [index, req] of requests.entries()) {
    assert.equal(await req.headerValue('prefer'), bridge ? null : 'respond-async')
    if (index) {
      const body = req.postDataJSON()
      assert.deepEqual(Object.keys(body), ['pending'])
      assert.match(body.pending, /^[A-Za-z0-9_-]{43}$/)
    }
  }
  const workspace = await opening.json()
  const { engine, database, space, rooms } = workspace
  assert.equal(workspace.transport, transport)
  const native = !bridge
  if (native) assert.equal(workspace.implementation, 'typescript')
  assert.ok(workspace.serverName)
  const coffee = rooms.find((r) => r.title === 'Coffee after standup')
  const actorId = (id) => coffee.people.find((person) => person.id === id).mxid
  assert.equal(engine, defaultEngine)
  assert.equal(database, databases[engine])
  assert.ok(['SQLite', 'ChimeraDB', 'MongoDB'].includes(database))
  await connected(sam)
  const share = sam.url()
  assert.equal(new URL(share).origin, origin)
  assert.equal(new URL(share).search, query)
  await expect(sam.locator('.d-brand small')).toHaveText(
    bridge ? 'Private bridge' : 'Native Matrix',
  )
  if (!bridge) {
    assert.notEqual(actorId('sam'), actorId('alex'))
    await expect(selector(sam, 'Act as')).toHaveAttribute('title', actorId('sam'))
  }
  const fragment = decodeURIComponent(new URL(share).hash)
  assert.match(fragment, /^#[a-f0-9]{32}\/![^/]+$/)
  assert.equal(fragment, '#' + space + '/' + coffee.id)
  await expect(selector(sam, 'Act as')).toHaveValue('sam')
  await expect(sam.locator('.d-toolbar h1')).toHaveText('Coffee after standup')
  await expect(sam.getByRole('article')).toHaveCount(5)
  await expect(sam.getByRole('complementary')).toContainText('Want to grab coffee')
  await expect(article(sam, 0)).toContainText('medical emergency')
  for (const i of [1, 2, 3]) await expect(article(sam, i)).toContainText('Needs review')
  await expect(article(sam, 4)).not.toContainText('Needs review')
  if (native) {
    step = 'identify the native server and local room database'
    await button(sam, 'Chat tools').click()
    const route = sam.getByRole('dialog').locator('.d-route')
    await expect(route).toContainText('Native Matrix · TypeScript')
    await expect(route).toContainText(database)
    await expect(route).toContainText(workspace.serverName)
    await button(sam, 'Close tools').click()
  }
  step = 'reject missing bearer token'
  const denied = await sam.request.get(origin + '/_matrix/client/v3/account/whoami', {
    headers: { 'X-Lab-Id': space },
    maxRedirects: 0,
  })
  assert.equal(denied.status(), 401)
  for (const path of [
    '/_matrix/federation/v1/version',
    '/_matrix/key/v2/server',
    '/_matrix/client/v3/user/@unlisted:example.invalid/filter/0',
    '/_synapse/admin/v1/server_version',
  ]) {
    step = 'restricted public path ' + path
    assert.ok([403, 404].includes((await get(path)).status()))
  }
  const internal = await sam.request.post(origin + '/matrix/api/internal', {
    data: { space },
    maxRedirects: 0,
  })
  assert.equal(internal.status(), 404)
  console.log(engine, database, transport, 'discovery and public access boundaries passed')

  step = 'desktop and phone layouts'
  await capture('coffee')
  await capture('coffee-phone', { width: 390, height: 844 })
  const meta = await article(sam, 1).locator('[data-slot="superchat-message-meta"]').boundingBox()
  const control = await button(sam, 'Reconfirm').boundingBox()
  assert.ok(Math.abs(meta.y - control.y) < 12)
  await sam.setViewportSize(viewport)
  step = 'join from a second browser as Alex'
  await alex.goto(share)
  await connected(alex)
  assert.equal(alex.url(), share)
  await selector(alex, 'Act as').selectOption({ label: 'Alex' })
  await connected(alex)
  if (!bridge) await expect(selector(alex, 'Act as')).toHaveAttribute('title', actorId('alex'))
  await expect(button(article(alex, 0), 'Edit message')).toBeVisible()
  await expect(article(alex, 1)).toContainText('Needs review')
  await expect(button(alex, 'Reconfirm')).toHaveCount(0)
  step = 'reconfirm and observe from Alex after reload'
  await button(sam, 'Reconfirm').click()
  await expect(article(alex, 1)).toContainText('Reconfirmed')
  await alex.reload()
  await expect(selector(alex, 'Act as')).toHaveValue('alex')
  await expect(article(alex, 1)).toContainText('Reconfirmed')
  step = 'edit and invalidate the earlier confirmation'
  const replacement = 'Want to get tea after lunch instead?'
  await button(article(alex, 0), 'Edit message').click()
  await alex.getByRole('dialog').getByRole('textbox').fill(replacement)
  await button(alex, 'Save edit').click()
  await expect(article(sam, 0)).toContainText(replacement)
  await expect(article(sam, 1)).toContainText('Needs review')
  await expect(button(sam, 'Reconfirm')).toBeVisible()
  console.log('Shared room, role isolation, live confirmation, reload and invalidation passed')

  step = 'bulk review and persisted confirmation'
  await selector(sam, 'Scenario').selectOption({ label: 'Five replies to review' })
  await expect(button(sam, 'Reconfirm all (5)')).toBeVisible()
  await capture('five', { width: 1280, height: 1060 })
  await button(sam, 'Reconfirm all (5)').click()
  const confirmed = sam.getByRole('article').filter({ hasText: 'Reconfirmed' })
  await expect(confirmed).toHaveCount(5)
  await sam.reload()
  await expect(confirmed).toHaveCount(5)
  await expect(button(sam, 'Reconfirm')).toHaveCount(0)
  await capture('five-confirmed', { width: 1280, height: 1060 })
  assert.equal(failures.length, 0)
  console.log('Desktop, 390px phone, bulk review and all five replies after reload passed')
} catch (error) {
  const line = /public-verify[.]mjs:(\d+)/.exec(error.stack)?.[1] ?? 'unknown'
  console.error('Check at line', line)
  console.error(
    'Verification failed during',
    step,
    'Browser errors and HTTP failures:',
    failures.join(', ') || 'none',
  )
  process.exitCode = 1
} finally {
  await browser.close()
}
