// Node 24.18. Exercise fresh, synthetic sample rooms only. Never log a workspace URL.
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const { chromium, expect: assertions } = createRequire(
  join(process.env.MIEWEB_UI_PATH, 'package.json'),
)('@playwright/test')
const expect = assertions.configure({ timeout: 45000 })
const bridge = process.env.MATRIX_TEST_BRIDGE === '1'
const native = !bridge
const transport = bridge ? 'bridge' : 'matrix'
const search = bridge ? '?transport=bridge' : ''
const servers = new Map()
const output = process.argv[2]
const origin = (engine) => 'https://superchat-' + engine + '.os.mieweb.org'
const button = (p, name) => p.getByRole('button', { name, exact: true })
const picker = (p, name) => p.getByRole('combobox', { name, exact: true })
const row = (p, i) => p.getByRole('article').nth(i)
const hash = (p) => new URL(p.url()).hash
const browser = await chromium.launch()
const failures = []
let phase = 'open the Hono workspace'

async function device() {
  const page = await browser.newPage({
    viewport: { width: 1290, height: 960 },
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  page.setDefaultTimeout(120000)
  page.on('pageerror', () => failures.push('browser error'))
  page.on('response', (r) => {
    if (r.status() >= 400) failures.push('HTTP ' + r.status())
  })
  return page
}
async function ready(page, engine, actor, timeout = 120000) {
  await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout })
  await expect(picker(page, 'Backend')).toHaveValue(engine)
  await expect(picker(page, 'Act as')).toHaveValue(actor)
  assert.equal(new URL(page.url()).origin, origin(engine))
  assert.equal(new URL(page.url()).search, search)
  await expect(page.locator('.d-brand small')).toHaveText(
    bridge ? 'Private bridge' : 'Native Matrix',
  )
  assert.match(hash(page), /^#[a-f0-9]{32}\/![^/]+$/)
}
async function capture(page, name) {
  if (!output) return
  const body = await page.locator('body').innerText()
  assert.ok(!body.includes(hash(page).slice(1, 33)))
  assert.doesNotMatch(body, /access_token|authorization:|Bearer /i)
  await page.mouse.move(0, 0)
  await page.evaluate(() => document.activeElement?.blur())
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' })
}
async function inspect(page, compared = false) {
  await page.getByText('Inspector', { exact: true }).click()
  const view = page.getByLabel('Authorized messages')
  await expect(view).toBeVisible()
  const json = await view.textContent()
  assert.doesNotMatch(json, /access_token|device_id|authorization|Bearer /i)
  assert.ok(!json.includes(hash(page).slice(1, 33)))
  const data = JSON.parse(json)
  assert.equal(data.engine, 'meteor')
  assert.equal(data.database, 'MongoDB')
  assert.equal(data.actor, 'sam')
  assert.equal(data.transport, transport)
  if (native) {
    assert.equal(data.implementation, 'typescript')
    if (compared) {
      assert.equal(data.comparison.length, 3)
      for (const peer of data.comparison) {
        assert.equal(peer.implementation, 'typescript')
        assert.equal(peer.serverName, servers.get(peer.engine))
        assert.equal(peer.match, true)
      }
    }
  }
  if (!bridge) {
    assert.equal(data.serverName, servers.get('meteor'))
    assert.ok(data.actorMxid.endsWith(':' + servers.get('meteor')))
  }
  assert.equal(data.roomId, hash(page).split('/')[1])
  assert.equal(data.messages.length, 6)
  const [question, answer] = data.messages
  assert.ok(Date.parse(question.editedAt) > Date.parse(question.time))
  if (!bridge) {
    assert.equal(answer.participantId, data.actorMxid)
    assert.ok(question.participantId.endsWith(':' + servers.get('fastify')))
  }
  assert.ok(question.metadata.revisionId !== question.id)
  assert.equal(answer.metadata.context[0].revision_id, question.id)
  assert.equal(answer.metadata.reviewedContext[0].revision_id, question.metadata.revisionId)
  // An import deliberately mints a fresh MXID for each synthetic participant.
  // Compare the stable actor IDs from each workspace, not hashed localparts.
  const space = hash(page).slice(1, 33)
  const workspace = await page.evaluate(async (space) => {
    const response = await fetch('/matrix/api/open', {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ space }),
    })
    if (response.status !== 200) throw new Error('Could not verify the participant list')
    return response.json()
  }, space)
  assert.equal(workspace.space, space)
  assert.equal(workspace.transport, transport)
  assert.equal(workspace.serverName, data.serverName)
  if (native) assert.equal(workspace.implementation, 'typescript')
  const { people } = workspace.rooms.find((room) => room.id === data.roomId)
  return data.messages.map((message) => {
    const actorId = bridge
      ? message.participantId.split(':')[0].slice(1)
      : people.find((p) => p.mxid === message.participantId)?.id
    assert.ok(people.some((p) => p.id === actorId))
    return { ...message, actorId }
  })
}

try {
  if (output) await mkdir(output, { recursive: true })
  const sam = await device()
  await sam.goto(origin('hono') + '/matrix/' + search, { waitUntil: 'commit' })
  await ready(sam, 'hono', 'sam', 310000)
  await expect(sam.locator('.d-toolbar h1')).toHaveText('Coffee after standup')
  const room = hash(sam)
  const samId = await picker(sam, 'Act as').getAttribute('title')
  if (!bridge) assert.match(samId, /^@[^:]+:.+$/)
  await expect(row(sam, 1)).toContainText('Needs review')
  await expect(row(sam, 4)).not.toContainText('Needs review')
  await capture(sam, 'hono-coffee')

  phase = 'copy an Alex invitation on Fastify'
  await button(sam, 'Chat tools').click()
  await expect(
    sam
      .getByRole('dialog')
      .getByRole('link', { name: bridge ? 'Try Matrix federation' : 'Try the private bridge' }),
  ).toHaveAttribute('href', bridge ? '/matrix/' : '/matrix/?transport=bridge')
  if (native) {
    const route = sam.getByRole('dialog').locator('.d-route')
    await expect(route).toContainText('Native Matrix · TypeScript')
    await expect(route).toContainText('SQLite')
    await expect(route).toContainText('exchange signed room events directly')
  }
  await picker(sam, 'Guest role').selectOption('alex')
  await picker(sam, 'Guest backend').selectOption('fastify')
  await capture(sam, 'hono-invitation')
  await button(sam, 'Copy invitation').click()
  await expect(button(sam, 'Copy invitation')).toContainText('Copied')
  const invite = await sam.evaluate(() => navigator.clipboard.readText())
  const expectedInvite = new URL('/matrix/' + search, origin('fastify'))
  expectedInvite.searchParams.set('as', 'alex')
  expectedInvite.hash = room
  assert.equal(invite, expectedInvite.href)
  await button(sam, 'Close tools').click()
  const alex = await device()
  await alex.goto(invite)
  await ready(alex, 'fastify', 'alex')
  assert.equal(hash(alex), room)
  if (!bridge) {
    const alexId = await picker(alex, 'Act as').getAttribute('title')
    assert.match(alexId, /^@[^:]+:.+$/)
    assert.notEqual(alexId, samId)
  }
  await expect(button(alex, 'Reconfirm')).toHaveCount(0)

  phase = 'receive a Fastify edit in Hono'
  const replacement = 'Want to reschedule coffee for tomorrow morning?'
  await button(row(alex, 0), 'Edit message').click()
  await alex.getByRole('dialog').getByRole('textbox').fill(replacement)
  await button(alex, 'Save edit').click()
  await expect(row(sam, 0)).toContainText(replacement)
  await expect(row(sam, 4)).toContainText('Needs review')
  await capture(sam, 'hono-after-edit')
  console.log('Hono → Fastify invitation, distinct roles and live edit passed.')

  phase = 'switch Sam to Meteor and reconfirm on the same room'
  await Promise.all([
    sam.waitForURL((url) => url.origin === origin('meteor') && url.hash === room),
    picker(sam, 'Backend').selectOption('meteor'),
  ])
  await ready(sam, 'meteor', 'sam')
  assert.equal(hash(sam), room)
  if (!bridge) await expect(picker(sam, 'Act as')).toHaveAttribute('title', samId)
  await expect(row(sam, 0)).toContainText(replacement)
  await button(row(sam, 1), 'Reconfirm').click()
  await expect(row(alex, 1)).toContainText('Reconfirmed')
  await alex.reload()
  await ready(alex, 'fastify', 'alex')
  await expect(row(alex, 1)).toContainText('Reconfirmed')
  await capture(alex, 'fastify-reconfirmed')
  await expect(row(sam, 1)).toContainText('Reconfirmed')
  await sam.setViewportSize({ width: 390, height: 844 })
  await capture(sam, 'meteor-phone')
  await sam.setViewportSize({ width: 1290, height: 960 })
  console.log('Meteor reconfirmation reached Fastify and survived reload.')

  if (native) {
    phase = 'Jordan reconfirms in Hono while Sam and Alex watch from other servers'
    const jordan = await device()
    await jordan.goto(origin('hono') + '/matrix/?as=jordan' + room)
    await ready(jordan, 'hono', 'jordan')
    await expect(row(jordan, 1)).toContainText('Reconfirmed')
    await button(row(jordan, 2), 'Reconfirm').click()
    await expect(row(alex, 2)).toContainText('Reconfirmed')
    await expect(row(sam, 2)).toContainText('Reconfirmed')
    await expect(row(jordan, 2)).toContainText('Reconfirmed')
    await capture(jordan, 'hono-reconfirmed')
    await jordan.close()
    console.log('Hono reconfirmation reached both Fastify and Meteor.')
  }

  phase = 'compare all stores on the untouched five-reply scenario'
  await picker(sam, 'Scenario').selectOption({ label: 'Five replies to review' })
  await expect(button(sam, 'Reconfirm all (5)')).toBeVisible()
  const original = hash(sam)
  await button(sam, 'Chat tools').click()
  const [comparison] = await Promise.all([
    sam.waitForResponse((response) => new URL(response.url()).pathname === '/matrix/api/compare'),
    button(sam, 'Compare all').click(),
  ])
  assert.ok(comparison.ok())
  if (!bridge) {
    for (const entry of (await comparison.json()).results) {
      assert.ok(entry.serverName && entry.match)
      if (native) assert.equal(entry.implementation, 'typescript')
      servers.set(entry.engine, entry.serverName)
    }
    assert.equal(new Set(servers.values()).size, 3)
  }
  const results = sam.getByRole('dialog').getByRole('listitem')
  await expect(results).toHaveCount(3)
  for (const db of ['SQLite', 'ChimeraDB', 'MongoDB']) {
    await expect(results.filter({ hasText: db })).toContainText('Matches')
  }
  for (const name of servers.values())
    await expect(results.filter({ hasText: name })).toContainText('Matches')
  if (native) await expect(results.filter({ hasText: 'TypeScript' })).toHaveCount(3)
  await capture(sam, 'compare-all')

  phase = 'inspect event references and download a portable archive'
  const before = await inspect(sam, true)
  await capture(sam, 'inspector')
  const [download] = await Promise.all([
    sam.waitForEvent('download'),
    button(sam, 'Export').click(),
  ])
  const file = await download.path()
  const json = await readFile(file, 'utf8')
  assert.doesNotMatch(json, /access_token|device_id|authorization|revision_id|origin_server_ts/i)
  assert.ok(!json.includes(original.slice(1, 33)))
  const archive = JSON.parse(json)
  assert.equal(archive.schema, 'superchat/v1')
  assert.equal(archive.title, 'Five replies to review')
  assert.equal(archive.actions.filter((a) => a.command.type === 'send').length, 6)
  assert.equal(archive.actions.at(-1).command.type, 'edit')

  phase = 'import into a new workspace and compare the restored conversation'
  const [chooser] = await Promise.all([
    sam.waitForEvent('filechooser'),
    button(sam, 'Import').click(),
  ])
  const imports = []
  sam.on('request', (req) => {
    if (new URL(req.url()).pathname === '/matrix/api/import') imports.push(req)
  })
  await chooser.setFiles({
    name: 'superchat.json',
    mimeType: 'application/json',
    buffer: Buffer.from(json),
  })
  await sam.waitForURL((url) => url.hash !== original && url.hash.startsWith('#'), {
    timeout: 310000,
  })
  assert.deepEqual(imports[0].postDataJSON().archive, archive)
  if (bridge) assert.equal(imports.length, 1)
  for (const [index, req] of imports.entries()) {
    assert.equal(await req.headerValue('prefer'), bridge ? null : 'respond-async')
    if (index) {
      const body = req.postDataJSON()
      assert.deepEqual(Object.keys(body), ['pending'])
      assert.match(body.pending, /^[A-Za-z0-9_-]{43}$/)
    }
  }
  await ready(sam, 'meteor', 'sam')
  await expect(button(sam, 'Reconfirm all (5)')).toBeVisible()
  assert.notEqual(hash(sam).slice(1, 33), original.slice(1, 33))
  assert.notEqual(hash(sam).split('/')[1], original.split('/')[1])
  await button(sam, 'Chat tools').click()
  const after = await inspect(sam)
  const describe = (rows) =>
    rows.map((r) => [r.actorId, r.text, r.revisions.map((v) => v.text), r.metadata.review])
  assert.deepEqual(describe(after), describe(before))
  assert.ok(after.every((row) => !before.some((old) => old.id === row.id)))
  await button(sam, 'Close tools').click()
  await capture(sam, 'meteor-imported')
  if (native) {
    phase = 'bulk reconfirmation in Meteor reaches both peers in one event'
    const jordan = await device()
    const imported = hash(sam)
    async function watchImportedRoom(page, engine, actor) {
      await page.goto(origin(engine) + '/matrix/?as=' + actor + imported)
      await ready(page, engine, actor)
      await expect(page.getByRole('article').filter({ hasText: 'Needs review' })).toHaveCount(5)
    }
    await Promise.all([
      watchImportedRoom(alex, 'fastify', 'alex'),
      watchImportedRoom(jordan, 'hono', 'jordan'),
    ])
    const puts = []
    sam.on('request', (req) => {
      if (req.method() === 'PUT') puts.push(req)
    })
    await sam.setViewportSize({ width: 390, height: 844 })
    await capture(sam, 'bulk-phone')
    await button(sam, 'Reconfirm all (5)').click()
    const confirmed = (page) => page.getByRole('article').filter({ hasText: 'Reconfirmed' })
    for (const page of [sam, alex, jordan]) await expect(confirmed(page)).toHaveCount(5)
    assert.equal(puts.length, 1)
    assert.equal(
      new URL(puts[0].url()).pathname.split('/').at(-2),
      'org.mieweb.superchat.reconfirm',
    )
    assert.equal(puts[0].postDataJSON().replies.length, 5)
    await capture(sam, 'bulk-phone-confirmed')
    await alex.reload()
    await expect(confirmed(alex)).toHaveCount(5)
    console.log('A single Meteor bulk action confirmed all five replies on every server.')
  }
  if (native) {
    phase = 'retired invitation offers a fresh start without silently switching rooms'
    // This synthetic legacy capability should return 404. Isolate the expected
    // response from the HTTP failure checks for the active participants.
    const retired = await browser.newPage()
    const space = '00f' + '0'.repeat(29)
    const link = origin('hono') + '/matrix/#' + space + '/!retired:fastify.superchat.test:18442'
    const attempts = []
    const isOpen = (r) => new URL(r.url()).pathname === '/matrix/api/open'
    retired.on('request', (req) => {
      if (isOpen(req)) attempts.push(req.postDataJSON())
    })
    const [response] = await Promise.all([retired.waitForResponse(isOpen), retired.goto(link)])
    assert.ok([404, 410].includes(response.status()))
    assert.equal(await response.request().headerValue('prefer'), null)
    await expect(
      retired.getByRole('heading', { name: 'This invitation is no longer available' }),
    ).toBeVisible()
    await expect(button(retired, 'Open fresh samples')).toBeVisible()
    assert.deepEqual(attempts, [{ space }])
    assert.equal(retired.url(), link)
    await capture(retired, 'retired-invitation')
    await retired.close()
    console.log('Retired invitations offer fresh samples without silently switching rooms.')
  }
  assert.equal(failures.length, 0)
  console.log(
    transport,
    'three host matches, live inspector, JSON export and independent reimport passed.',
  )
} catch (error) {
  // Playwright errors can contain complete URLs, assertion values or share capabilities.
  const line = /ui-parity[.]mjs:(\d+)/.exec(error.stack)?.[1] ?? 'unknown'
  console.error(
    'Failed during',
    phase,
    'at line',
    line,
    '·',
    failures.join(', ') || 'no HTTP failures',
  )
  process.exitCode = 1
} finally {
  await browser.close()
}
