import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { ClientEvent, MatrixClient, MemoryStore, SyncState } from 'matrix-js-sdk'
import { CONTEXT, RECONFIRM } from '../dist/revisions.js'
import { start } from '../test/launcher.mjs'
import { silenceSdkLogs } from '../test/sdk-logging.mjs'

const { chromium, expect } = createRequire(join(process.env.MIEWEB_UI_PATH, 'package.json'))(
  '@playwright/test',
)

test(
  'Chromium receives an SDK edit and the SDK syncs the browser reconfirmation',
  { timeout: 30000 },
  async (t) => {
    t.after(silenceSdkLogs())
    const app = await start(t, '--anon', '--temporary', '--port', '0')
    const device = await app.session({ name: 'Sam from Matrix' })
    const room = device.room.id
    const client = new MatrixClient({
      baseUrl: app.origin,
      store: new MemoryStore(),
      userId: device.user_id,
      deviceId: device.device_id,
      accessToken: device.access_token,
    })
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    const button = (name) => page.getByRole('button', { name, exact: true })
    const rows = page.getByRole('article')
    const events = []
    client.on(ClientEvent.Event, (event) => {
      if (event.getRoomId() === room && event.getSender() !== device.user_id) events.push(event)
    })
    async function until(ready) {
      const signal = AbortSignal.timeout(6000)
      while (!ready()) {
        const [state] = await once(client, ClientEvent.Sync, { signal })
        assert.notEqual(state, SyncState.Error)
      }
    }
    try {
      await client.startClient()
      await until(() => client.getRoom(room)?.getMyMembership() === 'join')
      await page.goto(app.origin)
      await page.getByLabel('Display name').fill('Alex')
      await button('Join room').click()
      await expect(page.getByText('Connected', { exact: true })).toBeVisible()
      const original = await client.sendTextMessage(room, 'Coffee after standup?')
      await expect(rows.first()).toContainText('Coffee after standup?')
      await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Yes ☕')
      await button('Send message').click()
      const reply = () => events.find((e) => e.getType() === 'm.room.message')
      await until(reply)
      assert.equal(reply().getContent().body, 'Yes ☕')
      assert.equal(reply().getContent()[CONTEXT][0].revision_id, original.event_id)
      const edit = await client.sendEvent(room, 'm.room.message', {
        msgtype: 'm.text',
        body: '* Lunch at noon?',
        'm.relates_to': { rel_type: 'm.replace', event_id: original.event_id },
        'm.new_content': { msgtype: 'm.text', body: 'Lunch at noon?' },
      })
      await expect(rows.first()).toContainText('Lunch at noon?')
      await expect(button('Reconfirm')).toBeVisible()
      const output = process.env.MATRIX_CHAT_EVIDENCE
      if (output) {
        await mkdir(output, { recursive: true })
        await page.mouse.move(0, 0)
        await page.screenshot({ path: join(output, 'sdk-edit.png') })
      }
      await button('Reconfirm').click()
      await expect(rows.last()).toContainText('Reconfirmed')
      const confirmation = () => events.find((e) => e.getType() === RECONFIRM)
      await until(confirmation)
      const item = confirmation().getContent().replies[0]
      assert.equal(confirmation().getSender(), reply().getSender())
      assert.equal(item.event_id, reply().getId())
      assert.deepEqual(item.context, [{ event_id: original.event_id, revision_id: edit.event_id }])
      if (output) await page.screenshot({ path: join(output, 'sdk-reconfirmed.png') })
    } finally {
      client.stopClient()
    }
  },
)
