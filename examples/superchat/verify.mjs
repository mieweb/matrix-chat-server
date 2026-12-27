import { MatrixClient, MemoryStore } from 'matrix-js-sdk'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { CONTEXT, RECONFIRM, projectTimeline } from '@mieweb/matrix-chat-server/revisions'
import { start } from './server.mjs'
import { silenceSdkLogs } from '../../test/sdk-logging.mjs'

const { chromium, expect } = createRequire(join(process.env.MIEWEB_UI_PATH, 'package.json'))(
  '@playwright/test',
)
const output = process.argv[2]
const evidence = {}
let hidden
const app = await start({
  port: 0,
  authorize: (id, { path }) => !(id === 'sam' && path[0] === 'rooms' && path[1] === hidden),
})
const restoreLogs = silenceSdkLogs()
let browser
const origin = app.listeningOrigin
const button = (page, name) => page.getByRole('button', { name, exact: true })
const article = (page, i) => page.getByRole('article').nth(i)
const select = (page, name, label) => page.getByRole('combobox', { name }).selectOption({ label })
const role = (page, label) => select(page, 'Act as', label)
const scenario = (page, label) => select(page, 'Scenario', label)
const visible = (page) => expect(page.getByText('Connected', { exact: true })).toBeVisible()
async function change(page, text) {
  await button(article(page, 0), 'Edit message').click()
  await page.getByRole('dialog').getByRole('textbox').fill(text)
  await button(page, 'Save edit').click()
  await expect(article(page, 0)).toContainText(text)
}

try {
  browser = await chromium.launch()
  if (output) await mkdir(output, { recursive: true })
  const pages = await Promise.all(
    [0, 1].map(() => browser.newPage({ viewport: { width: 1260, height: 900 } })),
  )
  const [sam, alex] = pages
  const errors = []
  for (const p of pages) {
    p.setDefaultTimeout(8000)
    p.on('pageerror', (e) => errors.push(e.name))
    await p.goto(origin)
    await visible(p)
  }
  const { rooms } = await (await sam.request.get(origin + '/demo')).json()
  const api = async (room, actor, method, path, data) => {
    const { access_token } = await (
      await sam.request.post(origin + '/demo/session', { data: { actor } })
    ).json()
    const url = origin + '/_matrix/client/v3/rooms/' + encodeURIComponent(room.id) + '/' + path
    return sam.request.fetch(url, {
      method,
      headers: { authorization: 'Bearer ' + access_token },
      data,
    })
  }
  async function capture(file, room) {
    const { chunk } = await (await api(room, 'sam', 'GET', 'messages?dir=f&limit=100')).json()
    const messages = projectTimeline(room.id, chunk)
    evidence[file] = {
      roomId: room.id,
      events: chunk
        .filter((e) => e.state_key === undefined)
        .map((e) => ({
          eventId: e.event_id,
          type: e.type,
          time: new Date(e.origin_server_ts).toISOString(),
        })),
      messages: messages.map(({ id, participantId, metadata, revisions }) => ({
        id,
        participantId,
        versions: [...revisions.map((r) => r.revisionId), metadata.revisionId],
        review: metadata.review,
        confirmation: metadata.reconfirmationId,
        context: metadata.context,
      })),
    }
    if (output) {
      await sam.mouse.move(0, 0)
      await sam.evaluate(() => document.activeElement.blur())
      await sam.screenshot({ path: join(output, file + '.png') })
    }
    return chunk
  }
  await role(alex, 'Alex')
  await visible(alex)
  await expect(sam.getByRole('article')).toHaveCount(5)
  for (const i of [1, 2, 3]) await expect(article(sam, i)).toContainText('Needs review')
  await expect(article(sam, 4)).not.toContainText('Needs review')
  await expect(article(sam, 0)).toBeInViewport()
  await expect(sam.getByRole('complementary')).toContainText('Want to grab coffee')
  await capture('panel', rooms[0])
  await sam.setViewportSize({ width: 390, height: 844 })
  await expect(article(sam, 0)).toBeInViewport()
  assert.equal(await sam.evaluate(() => document.documentElement.scrollWidth), 390)
  const byline = await article(sam, 1).locator('[data-slot="superchat-message-meta"]').boundingBox()
  const control = await button(sam, 'Reconfirm').boundingBox()
  assert.ok(Math.abs(byline.y - control.y) < 12, 'Mobile reconfirmation stays beside the timestamp')
  await capture('panel-phone', rooms[0])
  await button(sam, 'Show history').click()
  await expect(sam.getByRole('complementary')).toBeVisible()
  await button(sam, 'Close history').click()
  await sam.setViewportSize({ width: 1260, height: 900 })
  await button(sam, 'Reconfirm').click()
  await expect(article(alex, 1)).toContainText('Reconfirmed')
  await alex.reload()
  await expect(alex.getByRole('combobox', { name: 'Act as' })).toHaveValue('alex')
  await expect(article(alex, 1)).toContainText('Reconfirmed')
  console.log('Changed premise, late arrival and confirmation after reload passed')

  await scenario(sam, rooms[1].title)
  await expect(sam).toHaveURL(origin + '/#' + rooms[1].id)
  await alex.goto(sam.url())
  await expect(alex.getByRole('combobox', { name: 'Scenario' })).toHaveValue(rooms[1].id)
  await expect(alex.getByRole('combobox', { name: 'Act as' })).toHaveValue('alex')
  await role(alex, 'Jordan')
  await visible(alex)
  await expect(button(alex, 'Reconfirm')).toHaveCount(0)
  await expect(button(sam, 'Reconfirm all (5)')).toBeVisible()
  await sam.setViewportSize({ width: 1260, height: 1000 })
  await capture('panel-five', rooms[1])
  await button(sam, 'Reconfirm all (5)').click()
  await expect(alex.getByRole('article').filter({ hasText: 'Reconfirmed' })).toHaveCount(5)
  const confirmed = await capture('panel-confirmed', rooms[1])
  const batch = confirmed.filter((e) => e.type === RECONFIRM)
  assert.equal(batch.length, 1)
  assert.equal(batch[0].content.replies.length, 5)
  assert.equal(
    (
      await api(rooms[1], 'jordan', 'PUT', 'send/' + RECONFIRM + '/foreign', batch[0].content)
    ).status(),
    409,
  )
  await role(alex, 'Alex')
  await change(alex, 'Can you set up the picnic on Monday?')
  await expect(button(sam, 'Reconfirm all (5)')).toBeVisible()
  assert.equal(
    (await api(rooms[1], 'sam', 'PUT', 'send/' + RECONFIRM + '/stale', batch[0].content)).status(),
    409,
  )
  await expect(button(sam, 'Reconfirm all (5)')).toBeVisible()
  console.log('One bulk event, author controls, second edit and stale confirmation passed')

  await scenario(sam, rooms[3].title)
  await sam.setViewportSize({ width: 1140, height: 750 })
  await expect(article(sam, 1)).toContainText('Context unknown')
  await capture('panel-unknown', rooms[3])
  await button(sam, 'Reconfirm').click()
  await expect(article(sam, 1)).toContainText('Reconfirmed')
  console.log('Unannotated Matrix reply and explicit review passed')

  await Promise.all(pages.map((p) => scenario(p, rooms[4].title)))
  await Promise.all(pages.map(visible))
  await sam.context().setOffline(true)
  const composer = sam.getByRole('textbox', { name: 'Message', exact: true })
  await composer.fill('Absolutely!')
  await change(alex, 'Will you cover my shift this weekend?')
  await sam.context().setOffline(false)
  await expect(article(sam, 0)).toContainText('cover my shift', { timeout: 15000 })
  await button(sam, 'Send message').click()
  await expect(article(sam, 1)).toContainText('Needs review')
  await sam
    .locator('[data-slot="superchat-thread-viewport"] > div')
    .first()
    .evaluate((n) => (n.scrollTop = 0))
  const offline = await capture('panel-offline', rooms[4])
  const original = offline.find((e) => e.type === 'm.room.message')
  const reply = offline.find((e) => e.content.body === 'Absolutely!')
  assert.equal(reply.content[CONTEXT][0].revision_id, original.event_id)
  assert(reply.origin_server_ts > offline.find((e) => e.content['m.new_content']).origin_server_ts)
  console.log('Offline draft retained the observed revision across reconnect')

  sam.once('dialog', (d) => d.accept())
  await button(sam, 'Redact message').click()
  await expect(alex.getByRole('article')).toHaveCount(1)
  await sam.reload()
  await scenario(sam, rooms[4].title)
  await visible(sam)
  await expect(sam.getByRole('article')).toHaveCount(1)
  await expect(sam.locator('body')).not.toContainText('Absolutely!')
  hidden = rooms[4].id
  await expect(sam.getByText('Room unavailable')).toBeVisible()
  await expect(sam.getByRole('article')).toHaveCount(0)
  await expect(sam.locator('body')).not.toContainText('cover my shift')
  hidden = null
  await scenario(sam, rooms[2].title)
  await visible(sam)
  // Use the SDK's normal text API from another device, without a SuperChat extension.
  const session = await (
    await sam.request.post(origin + '/demo/session', { data: { actor: 'alice' } })
  ).json()
  const sdk = new MatrixClient({
    store: new MemoryStore(),
    baseUrl: origin,
    userId: session.user_id,
    deviceId: session.device_id,
    accessToken: session.access_token,
  })
  try {
    await sdk.startClient()
    const roomId = rooms[2].id
    await expect.poll(() => sdk.getRoom(roomId)?.getMyMembership()).toBe('join')
    const room = sdk.getRoom(roomId)
    const subject = 'Should we still go to the store?'
    const { event_id } = await sdk.sendTextMessage(roomId, subject)
    const question = sam.getByRole('article').filter({ hasText: subject })
    await expect(question).toContainText('Context unknown')
    await expect.poll(() => room.findEventById(event_id)?.getContent().body).toBe(subject)
    const reply = 'Yes to the store.'
    await composer.fill(reply)
    await button(sam, 'Send message').click()
    const latest = () => room.getLiveTimeline().getEvents().at(-1)
    await expect.poll(() => latest()?.getContent().body).toBe(reply)
    const answer = latest()
    assert.equal(answer.getSender(), '@sam:demo.test')
    assert.equal((await sdk.fetchRoomEvent(roomId, answer.getId())).content.body, reply)
    await expect(sam.getByRole('article').filter({ hasText: reply })).toBeVisible()
    await sam
      .locator('[data-slot="superchat-thread-viewport"] > div')
      .first()
      .evaluate((n) => (n.scrollTop = 0))
    await expect(question).toBeInViewport()
    await expect(sam.getByRole('article').filter({ hasText: reply })).toBeInViewport()
    const history = await capture('panel-sdk', rooms[2])
    assert.equal(history.at(-1).event_id, answer.getId())
    console.log('SDK continuous sync and SuperChat exchanged text with matching event IDs')
  } finally {
    sdk.stopClient()
  }
  assert.equal((await api(rooms[2], 'sam', 'POST', 'leave', {})).status(), 200)
  await expect(sam.getByText('Room unavailable')).toBeVisible()
  await expect(sam.getByRole('article')).toHaveCount(0)
  console.log('Redaction, host visibility reset and leave cleared the panel')
  assert.deepEqual(errors, [])
  if (output)
    await writeFile(join(output, 'panel-evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
} finally {
  await browser?.close()
  // The final SDK long poll may still occupy a keep-alive connection.
  app.server.closeAllConnections()
  await app.close()
  restoreLogs()
}
