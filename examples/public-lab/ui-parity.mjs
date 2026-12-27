// Node 24.18. Exercise fresh, synthetic sample rooms only. Never log a workspace URL.
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const { chromium, expect: assertions } = createRequire(
  join(process.env.MIEWEB_UI_PATH, 'package.json'),
)('@playwright/test')
const expect = assertions.configure({ timeout: 25000 })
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
  page.setDefaultTimeout(25000)
  page.on('pageerror', () => failures.push('browser error'))
  page.on('response', (r) => {
    if (r.status() >= 400) failures.push('HTTP ' + r.status())
  })
  return page
}
async function ready(page, engine, actor) {
  await expect(page.getByText('Connected', { exact: true })).toBeVisible()
  await expect(picker(page, 'Backend')).toHaveValue(engine)
  await expect(picker(page, 'Act as')).toHaveValue(actor)
  assert.equal(new URL(page.url()).origin, origin(engine))
  assert.equal(new URL(page.url()).search, '')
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
async function inspect(page) {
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
  assert.equal(data.roomId, hash(page).split('/')[1])
  assert.equal(data.messages.length, 6)
  const [question, answer] = data.messages
  assert.ok(Date.parse(question.editedAt) > Date.parse(question.time))
  assert.ok(question.metadata.revisionId !== question.id)
  assert.equal(answer.metadata.context[0].revision_id, question.id)
  assert.equal(answer.metadata.reviewedContext[0].revision_id, question.metadata.revisionId)
  return data.messages
}

try {
  if (output) await mkdir(output, { recursive: true })
  const sam = await device()
  await sam.goto(origin('hono') + '/matrix/')
  await ready(sam, 'hono', 'sam')
  await expect(sam.locator('.d-toolbar h1')).toHaveText('Coffee after standup')
  const room = hash(sam)
  await expect(row(sam, 1)).toContainText('Needs review')
  await expect(row(sam, 4)).not.toContainText('Needs review')
  await capture(sam, 'hono-coffee')

  phase = 'copy an Alex invitation on Fastify'
  await button(sam, 'Chat tools').click()
  await picker(sam, 'Guest role').selectOption('alex')
  await picker(sam, 'Guest backend').selectOption('fastify')
  await capture(sam, 'hono-invitation')
  await button(sam, 'Copy invitation').click()
  await expect(button(sam, 'Copy invitation')).toContainText('Copied')
  const invite = await sam.evaluate(() => navigator.clipboard.readText())
  assert.equal(invite, origin('fastify') + '/matrix/?as=alex' + room)
  await button(sam, 'Close tools').click()
  const alex = await device()
  await alex.goto(invite)
  await ready(alex, 'fastify', 'alex')
  assert.equal(hash(alex), room)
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

  phase = 'compare all stores on the untouched five-reply scenario'
  await picker(sam, 'Scenario').selectOption({ label: 'Five replies to review' })
  await expect(button(sam, 'Reconfirm all (5)')).toBeVisible()
  const original = hash(sam)
  await button(sam, 'Chat tools').click()
  await button(sam, 'Compare all').click()
  const results = sam.getByRole('dialog').getByRole('listitem')
  await expect(results).toHaveCount(3)
  for (const db of ['SQLite', 'ChimeraDB', 'MongoDB']) {
    await expect(results.filter({ hasText: db })).toContainText('Matches')
  }
  await capture(sam, 'compare-all')

  phase = 'inspect event references and download a portable archive'
  const before = await inspect(sam)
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
  await chooser.setFiles({
    name: 'superchat.json',
    mimeType: 'application/json',
    buffer: Buffer.from(json),
  })
  await sam.waitForURL((url) => url.hash !== original && url.hash.startsWith('#'))
  await ready(sam, 'meteor', 'sam')
  await expect(button(sam, 'Reconfirm all (5)')).toBeVisible()
  assert.notEqual(hash(sam).slice(1, 33), original.slice(1, 33))
  assert.notEqual(hash(sam).split('/')[1], original.split('/')[1])
  await button(sam, 'Chat tools').click()
  const after = await inspect(sam)
  const describe = (rows) =>
    rows.map((r) => [
      r.participantId.split(':')[0],
      r.text,
      r.revisions.map((v) => v.text),
      r.metadata.review,
    ])
  assert.deepEqual(describe(after), describe(before))
  assert.ok(after.every((row) => !before.some((old) => old.id === row.id)))
  await button(sam, 'Close tools').click()
  await capture(sam, 'meteor-imported')
  assert.equal(failures.length, 0)
  console.log(
    'Three database matches, live inspector, JSON export and independent reimport passed.',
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
