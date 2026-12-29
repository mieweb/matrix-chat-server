import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { ClientEvent, MatrixClient, MemoryStore, SyncState } from 'matrix-js-sdk'
import { CONTEXT, contextFor } from '../dist/revisions.js'
import { createClient } from '../examples/superchat/client.mjs'
import { start } from './launcher.mjs'
import { silenceSdkLogs } from './sdk-logging.mjs'

test(
  'standalone Matrix SDK and SuperChat exchange a question and a contextual reply',
  { timeout: 20000 },
  async (t) => {
    t.after(silenceSdkLogs())
    const app = await start(t, '--anon', '--temporary', '--port', '0')
    const sam = await app.session({ name: 'Sam' })
    const alex = await app.session({ name: 'Alex' })
    assert.equal(sam.status, 200)
    assert.equal(alex.status, 200)
    const room = sam.room.id
    const sdk = new MatrixClient({
      baseUrl: app.origin,
      store: new MemoryStore(),
      userId: sam.user_id,
      deviceId: sam.device_id,
      accessToken: sam.access_token,
    })

    // Node has no document base for the web client's relative URLs.
    // Both clients send real requests to the same running CLI.
    const fetch = globalThis.fetch
    t.mock.method(globalThis, 'fetch', (url, init) =>
      fetch(typeof url === 'string' && url.startsWith('/') ? new URL(url, app.origin) : url, init),
    )
    async function until(ready) {
      const signal = AbortSignal.timeout(5000)
      while (!ready()) {
        const [state] = await once(sdk, ClientEvent.Sync, { signal })
        assert.notEqual(state, SyncState.Error)
      }
    }
    try {
      await sdk.startClient()
      await until(() => sdk.getRoom(room)?.getMyMembership() === 'join')
      const question = await sdk.sendTextMessage(room, 'Coffee after standup?')
      const stop = new AbortController()
      const web = createClient(
        room,
        alex,
        AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
      )
      let messages
      await web.watch(
        (rows) => {
          if (!rows?.length) return
          messages = rows
          stop.abort()
        },
        () => {},
      )
      assert.equal(messages?.length, 1)
      assert.equal(messages[0].id, question.event_id)
      assert.equal(messages[0].participantId, sam.user_id)
      assert.equal(messages[0].text, 'Coffee after standup?')

      const context = contextFor(messages, question.event_id)
      const reply = await createClient(room, alex, AbortSignal.timeout(5000)).send(
        'Yes ☕',
        context,
      )
      const findReply = () => sdk.getRoom(room)?.findEventById(reply.event_id)
      await until(findReply)
      const incoming = findReply()
      assert.equal(incoming.getSender(), alex.user_id)
      assert.equal(incoming.getContent().body, 'Yes ☕')
      assert.deepEqual(incoming.getContent()[CONTEXT], context)
    } finally {
      sdk.stopClient()
    }
  },
)
