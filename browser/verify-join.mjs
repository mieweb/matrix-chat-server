// Two independent mxchat processes, with the invitation passed only through stdin.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { acceptInvitation, binary, folder, interactive } from '../test/launcher.mjs'

const { chromium, expect: check } = createRequire(join(process.env.MIEWEB_UI_PATH, 'package.json'))(
  '@playwright/test',
)
const expect = check.configure({ timeout: 20000 })
const button = (page, name) => page.getByRole('button', { name, exact: true })
const composer = (page) => page.getByRole('textbox', { name: 'Message', exact: true })
const selector = (page) => page.getByRole('combobox', { name: 'Room' })
const messages = (page) => page.getByRole('article')
const invitation = async (cli) => (await cli.wait(/Invitation\s+(mxchat:\/\/join#[\w-]+)\r?\n/))[1]

async function send(page, text) {
  await composer(page).fill(text)
  await button(page, 'Send message').click()
  await expect(messages(page).last()).toContainText(text)
}

async function edit(page, text) {
  await button(page, 'Edit message').click()
  await page.getByRole('dialog').getByRole('textbox').fill(text)
  await button(page, 'Save edit').click()
}

async function capture(page, name) {
  const evidence = process.env.MATRIX_CHAT_EVIDENCE
  if (!evidence) return
  await mkdir(evidence, { recursive: true })
  await page.mouse.move(0, 0)
  await page.screenshot({ path: join(evidence, name + '.png') })
}

async function signIn(page, origin, name) {
  await page.goto(origin)
  await page.getByLabel('Display name').fill(name)
  await button(page, 'Join room').click()
  await expect(page.getByText('Connected', { exact: true })).toBeVisible()
}

async function enter(t, browser, action, name, width) {
  const dataDir = folder(t)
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
    dataDir,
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
  return { cli, page, dataDir }
}

test(
  'invite and join open the same room automatically and keep a private draft in its own tab',
  { timeout: 120000 },
  async (t) => {
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const host = await enter(t, browser, 'invite', 'Alex', 1090)
    const offer = await invitation(host.cli)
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
    draft.once('dialog', (dialog) => dialog.dismiss())
    await selector(draft).selectOption(await selector(page).inputValue())
    await expect(selector(draft)).toHaveValue(draftRoom)
    await expect(composer(draft)).toHaveValue('Private note in progress')
    await button(page, 'Room members').click()
    await expect(page.getByRole('listitem')).toHaveCount(2)
    await expect(page.getByRole('dialog')).toContainText('Alex')
    await expect(page.getByRole('dialog')).toContainText('Sam (you)')
    await button(page, 'Close members').click()
    await send(page, 'Count me in!')
    await expect(messages(host.page).last()).toContainText('Count me in!')
    await expect(messages(host.page).last()).toContainText('Sam')
    await edit(host.page, 'Coffee tomorrow instead?')
    await expect(messages(page).last()).toContainText('Needs review')
    await button(page, 'Reconfirm').click()
    await expect(messages(host.page).last()).toContainText('Reconfirmed')

    await capture(host.page, 'invited-room')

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
    await capture(page, 'joined-room')
    await selector(page).selectOption({ index: 0 })
    await expect(page.getByText('Connected', { exact: true })).toBeVisible()
    await expect(messages(page)).toHaveCount(0)
    await expect(composer(draft)).toHaveValue('Private note in progress')
  },
)

test(
  'one browser joins three rooms, loses access to one and sees a three-server edit reconfirmed',
  { timeout: 120000 },
  async (t) => {
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const host = await enter(t, browser, 'invite', 'Alex', 1090)
    const guest = await enter(t, browser, 'join', 'Sam', 390)
    const { page } = guest
    const choose = selector(page)
    const first = await acceptInvitation(host.cli, guest.cli, await invitation(host.cli))
    await expect(choose).toHaveValue(first)
    const question = 'Can you join the design review on Tuesday?'
    await send(page, question)
    await expect(messages(host.page).last()).toContainText(question)
    await choose.selectOption({ index: 0 })
    await expect(page.getByText('Connected', { exact: true })).toBeVisible()
    const local = await choose.inputValue()

    // Reuse both running servers and their existing browser credentials.
    const again = async (invite, participant) => {
      const joining = await interactive(t, 'join', '--data-dir', participant.dataDir)
      assert.equal(joining.origin, participant.cli.origin)
      return acceptInvitation(invite, joining, await invitation(invite))
    }
    const secondHost = await interactive(t, 'invite', '--data-dir', host.dataDir, '--room', 'other')
    assert.equal(secondHost.origin, host.cli.origin)
    const second = await again(secondHost, guest)
    await expect(choose.locator('option')).toHaveCount(3)
    await expect(choose).toHaveValue(local)
    await choose.selectOption(second)
    await expect(page.getByRole('heading', { name: '#other', exact: true, level: 1 })).toBeVisible()
    await expect(messages(page)).toHaveCount(0)
    await send(page, 'Only in the second room')
    await expect(selector(host.page)).toHaveValue(second)
    await expect(messages(host.page).last()).toContainText('Only in the second room')
    await choose.selectOption(first)
    await expect(messages(page)).toHaveCount(1)
    await expect(messages(page).first()).toContainText(question)

    // The same visible name from another host must still be selectable by ID.
    const other = await enter(t, browser, 'invite', 'Pat', 960)
    const third = await again(other.cli, guest)
    await expect(choose.locator('option')).toHaveCount(4)
    for (const owner of ['Alex', 'Pat'])
      await expect(choose.getByRole('option', { name: 'design · ' + owner })).toHaveCount(1)
    await expect(choose).toHaveValue(first)
    await choose.selectOption(third)
    await expect(messages(page)).toHaveCount(0)
    const separate = 'Can we review the landing page today?'
    await send(page, separate)
    await expect(messages(other.page).last()).toContainText(separate)
    await send(other.page, 'Sure, after lunch.')
    await expect(messages(page).last()).toContainText('Sure, after lunch.')
    await capture(page, 'other-design')
    await expect(messages(host.page)).toHaveCount(1)
    await choose.selectOption(second)
    await expect(messages(page).first()).toContainText('Only in the second room')
    await capture(page, 'multiple-rooms')

    const member = (await secondHost.wait(/^Peer\s+Sam\s+(@\S+)/m))[1]
    // Sam is offline for the event immediately before the kick. On
    // reconnection the browser must leave the room without receiving it.
    const hostCommand = (...args) =>
      execFileSync(process.execPath, [binary, ...args, '--data-dir', host.dataDir])
    const peer = member.slice(member.indexOf(':') + 1)
    hostCommand('pause', '--peer', peer)
    await send(host.page, 'While Sam was offline')
    await expect(messages(page)).toHaveCount(1)
    hostCommand('remove', '--room', second, '--member', member)
    hostCommand('resume', '--peer', peer)
    await expect(choose).toHaveValue(local)
    await expect(choose.locator('option')).toHaveCount(3)
    await expect(page.getByText(/no longer have access/)).toBeVisible()
    await expect(messages(page)).toHaveCount(0)
    await capture(page, 'removed-offline')
    await choose.selectOption(first)
    await expect(messages(page).first()).toContainText(question)
    await expect(messages(page)).toHaveCount(1)

    // Alex invites Pat to the original room. All three servers are already
    // running, and Sam and Pat also share a separate room with the same name.
    const group = await interactive(t, 'invite', '--data-dir', host.dataDir, '--room', 'design')
    assert.equal(await again(group, other), first)
    await Promise.all(
      [host, other].map(async ({ page }) => {
        await selector(page).selectOption(first)
        await expect(messages(page).first()).toContainText(question)
      }),
    )
    await button(host.page, 'Room members').click()
    const members = host.page.getByRole('listitem')
    await expect(members).toHaveCount(3)
    for (const name of ['Alex', 'Sam', 'Pat'])
      await expect(members.filter({ hasText: name })).toHaveCount(1)
    await capture(host.page, 'group-members')
    await button(host.page, 'Close members').click()

    await send(host.page, 'Yes, I’ll be there.')
    await expect(messages(other.page).last()).toContainText('Yes, I’ll be there.')
    await send(other.page, 'Count me in!')
    await expect(messages(page).last()).toContainText('Count me in!')
    await edit(page, 'Can you join the design review on Thursday instead?')
    for (const participant of [host, other]) {
      await expect(messages(participant.page).filter({ hasText: 'Needs review' })).toHaveCount(2)
    }
    await button(other.page, 'Reconfirm').click()
    await expect(messages(page).filter({ hasText: 'Reconfirmed' })).toHaveCount(1)
    await capture(page, 'group-review')
    await button(host.page, 'Reconfirm').click()
    for (const participant of [host, guest, other]) {
      await expect(messages(participant.page).filter({ hasText: 'Reconfirmed' })).toHaveCount(2)
      await expect(messages(participant.page)).toHaveCount(3)
    }
    await capture(host.page, 'group-reconfirmed')
    await choose.selectOption(third)
    await expect(messages(page).first()).toContainText(separate)
    await expect(messages(page).last()).toContainText('Sure, after lunch.')
    await expect(messages(page)).toHaveCount(2)
  },
)
