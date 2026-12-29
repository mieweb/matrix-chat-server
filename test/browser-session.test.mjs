import assert from 'node:assert/strict'
import test from 'node:test'
import { withRenewal } from '../browser/session.mjs'
import { createClient } from '../examples/superchat/client.mjs'

const expired = { user_id: '@sam:chat.test', expires_in_ms: 0, credential: 'device' }

test(
  'a busy session endpoint reconnects the same watcher with a renewed token',
  { timeout: 10000 },
  async (t) => {
    const room = '!room:chat.test'
    const controller = new AbortController()
    const failures = [503, 429]
    t.mock.method(globalThis, 'fetch', async (path, { headers }) => {
      if (path === '/api/session') {
        assert.equal(headers.authorization, 'Bearer device')
        if (failures.length) return new Response(null, { status: failures.shift() })
        return Response.json({ ...expired, expires_in_ms: 3600000, access_token: 'renewed' })
      }
      assert.equal(headers.authorization, 'Bearer renewed')
      if (path.endsWith('/sync'))
        return Response.json({ rooms: { join: { [room]: { timeline: { events: [] } } } } })
      assert.match(path, /\/messages\?/)
      return Response.json({ chunk: [] })
    })
    const client = createClient(room, withRenewal(expired), controller.signal)
    const states = []
    const updates = []
    await client.watch(
      (messages) => updates.push(messages),
      (state) => {
        states.push(state)
        if (state === 'Connected') controller.abort()
      },
    )
    assert.deepEqual(states, ['Reconnecting', 'Reconnecting', 'Connected'])
    assert.deepEqual(updates, [[]])
  },
)

test('a rejected credential stops the watcher without retrying', async (t) => {
  for (const status of [401, 403]) {
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }))
    const client = createClient(
      '!room:chat.test',
      withRenewal(expired),
      new AbortController().signal,
    )
    await assert.rejects(client.watch(assert.fail, assert.fail), { status })
  }
})
