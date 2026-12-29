// Two independent mxchat processes, with the invitation passed only through stdin.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { acceptInvitation, folder, interactive } from '../test/launcher.mjs'

const { chromium, expect: check } = createRequire(join(process.env.MIEWEB_UI_PATH, 'package.json'))(
  '@playwright/test',
)
const expect = check.configure({ timeout: 20000 })
const button = (page, name) => page.getByRole('button', { name, exact: true })
const composer = (page) => page.getByRole('textbox', { name: 'Message', exact: true })
const selector = (page) => page.getByRole('combobox', { name: 'Room' })
const messages = (page) => page.getByRole('article')

async function send(page, text) {
  await composer(page).fill(text)
  await button(page, 'Send message').click()
  await expect(messages(page).last()).toContainText(text)
}

async function signIn(page, origin, name) {
  await page.goto(origin)
  await page.getByLabel('Display name').fill(name)
  await button(page, 'Join room').click()
  await expect(page.getByText('Connected', { exact: true })).toBeVisible()
}

async function enter(t, browser, action, name, width) {
  const cli = await interactive(
    t,
    action,
    '--anon',
    '--peer-only',
    '--address',
    '127.0.0.1',
    '--port',
    '0',
    '--lan-port',
    '0',
    '--data-dir',
    folder(t),
    ...(action === 'invite' ? ['--room', 'design'] : []),
  )
  const context = await browser.newContext({ viewport: { width, height: 850 } })
  const page = await context.newPage()
  await signIn(page, cli.origin, name)
  const code = (await cli.wait(/Connect terminal[^\n]*?([a-f0-9]{12})/))[1]
  await button(page, 'Room members').click()
  await button(page, 'Connect terminal').click()
  await page.getByLabel('One-time code').fill(code)
  await button(page, 'Approve terminal').click()
  await expect(page.getByText(/Approved. Return/)).toBeVisible()
  await button(page, 'Close members').click()
  return { cli, page }
}

test(
  'invite and join open the same room automatically and keep a private draft in its own tab',
  { timeout: 120000 },
  async (t) => {
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const host = await enter(t, browser, 'invite', 'Alex', 1090)
    const offer = (await host.cli.wait(/Invitation\s+(mxchat:\/\/join#[\w-]+)\r?\n/))[1]
    await expect(
      host.page.getByRole('heading', { name: '#design', exact: true, level: 1 }),
    ).toBeVisible()
    await send(host.page, 'Coffee after standup?')

    const guest = await enter(t, browser, 'join', 'Sam', 390)
    const draft = await guest.page.context().newPage()
    await draft.goto(guest.cli.origin)
    await composer(draft).fill('Private note in progress')
    // A pending send clears the text box until SuperChat restores a failed draft.
    const pending = await guest.page.context().newPage()
    await pending.goto(guest.cli.origin)
    const delivery = Promise.withResolvers()
    await pending.route('**/_matrix/client/v3/rooms/*/send/**', (route) => delivery.resolve(route))
    await composer(pending).fill('Private message awaiting delivery')
    await button(pending, 'Send message').click()
    const route = await delivery.promise
    await expect(composer(pending)).toHaveValue('')
    await acceptInvitation(host.cli, guest.cli, offer)
    const page = guest.page
    await expect(
      page.getByRole('heading', { name: '#design', exact: true, level: 1 }),
    ).toBeVisible()
    await expect(messages(page).first()).toContainText('Coffee after standup?')
    await expect(messages(page).first()).toContainText('Alex')
    await expect(selector(draft)).toBeVisible()
    await expect(composer(draft)).toHaveValue('Private note in progress')
    await expect(messages(draft)).toHaveCount(0)
    const draftRoom = await selector(draft).inputValue()
    await expect(selector(pending)).toBeVisible()
    await expect(selector(pending)).toHaveValue(draftRoom)
    await expect(selector(pending)).toBeDisabled()
    await route.fulfill({ status: 503, body: '{}' })
    await expect(selector(pending)).toBeEnabled()
    await expect(composer(pending)).toHaveValue('Private message awaiting delivery')
    await expect(messages(host.page)).toHaveCount(1)
    await button(page, 'Room members').click()
    await expect(page.getByRole('listitem')).toHaveCount(2)
    await expect(page.getByRole('dialog')).toContainText('Alex')
    await expect(page.getByRole('dialog')).toContainText('Sam (you)')
    await button(page, 'Close members').click()
    await send(page, 'Count me in!')
    await expect(messages(host.page).last()).toContainText('Count me in!')
    await expect(messages(host.page).last()).toContainText('Sam')
    await button(host.page, 'Edit message').click()
    await host.page.getByRole('dialog').getByRole('textbox').fill('Coffee tomorrow instead?')
    await button(host.page, 'Save edit').click()
    await expect(messages(page).last()).toContainText('Needs review')
    await button(page, 'Reconfirm').click()
    await expect(messages(host.page).last()).toContainText('Reconfirmed')

    const evidence = process.env.MATRIX_CHAT_EVIDENCE
    if (evidence) {
      await mkdir(evidence, { recursive: true })
      await host.page.mouse.move(0, 0)
      await host.page.screenshot({ path: join(evidence, 'invited-room.png') })
    }

    // A different person on the same server cannot discover this room.
    const other = await browser.newPage()
    const listed = other.waitForResponse(guest.cli.origin + '/api/rooms')
    await signIn(other, guest.cli.origin, 'Taylor')
    const { rooms, focus } = await (await listed).json()
    assert.equal(focus, undefined)
    assert.equal(rooms.length, 1)
    await expect(selector(other)).toHaveCount(0)

    // A fresh load must select the joined room and read the local copy,
    // even when the inviting server has gone offline.
    const roomId = await selector(host.page).inputValue()
    await host.cli.stop()
    await page.reload()
    await expect(messages(page).last()).toContainText('Reconfirmed')
    assert.equal(await selector(page).inputValue(), roomId)
    if (evidence) {
      await page.mouse.move(0, 0)
      await page.screenshot({ path: join(evidence, 'joined-room.png') })
    }
    await selector(page).selectOption({ index: 0 })
    await expect(page.getByText('Connected', { exact: true })).toBeVisible()
    await expect(messages(page)).toHaveCount(0)
    await expect(composer(draft)).toHaveValue('Private note in progress')
  },
)
