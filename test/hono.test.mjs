import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Hono } from 'hono'
import { localUserId } from '@mieweb/matrix-chat-server'
import { mountMatrix } from '../examples/hono/server.mjs'

const serverName = 'hospital.example.org'
const mxid = (id) => localUserId(id, serverName)

function fixture(t) {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'matrix-hono-'))
  const active = new Set(['alice', 'sam', 'jordan'])
  const sessions = new Map()
  let app, db
  function reopen() {
    db?.close()
    db = new DatabaseSync(join(directory.path, 'pilot.sqlite'))
    app = new Hono()
    app.get('/health', (c) => c.json({ ok: true }))
    app.use('/chat/session', async (c, next) => {
      const session = sessions.get(c.req.header('authorization'))
      if (session) c.set('session', session)
      await next()
    })
    mountMatrix(app, {
      db,
      serverName,
      identity: {
        authenticate: (session) => ({ id: session.account }),
        isActive: (id) => active.has(id),
      },
    })
  }
  reopen()
  t.after(() => {
    db.close()
    directory.remove()
  })
  const request = (path, options) => app.request(path, options)
  async function login(account) {
    const authorization = 'Bearer ' + randomUUID()
    sessions.set(authorization, { account })
    const response = await request('/chat/session', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'forged' }),
    })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.status, 200)
    const { user_id, access_token } = await response.json()
    assert.equal(user_id, mxid(account))
    return async (method, path, body, status = 200) => {
      const response = await request('/_matrix/client/v3/' + path, {
        method,
        headers: { authorization: 'Bearer ' + access_token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      assert.equal(response.status, status)
      return response.json()
    }
  }
  return { request, login, reopen, active }
}

test('Hono keeps host routes and SQLite preserves device, room, history and transaction IDs', async (t) => {
  const { request, login, reopen } = fixture(t)
  assert.deepEqual(await (await request('/health')).json(), { ok: true })
  const alice = await login('alice')
  const sam = await login('sam')
  const device = await sam('GET', 'account/whoami')
  const { room_id } = await alice('POST', 'createRoom', { invite: [mxid('sam')] })
  await sam('POST', 'join/' + room_id, {})
  const room = 'rooms/' + room_id
  const send = room + '/send/m.room.message/once'
  const body = { msgtype: 'm.text', body: 'See you at the café ☕', sender: mxid('alice') }
  const sent = await sam('PUT', send, body)
  const before = await alice('GET', room + '/event/' + sent.event_id)
  assert.equal(before.sender, mxid('sam'))
  assert.equal(before.content.body, body.body)
  reopen()
  assert.deepEqual(await sam('GET', 'account/whoami'), device)
  assert.deepEqual(await sam('PUT', send, body), sent)
  const { chunk } = await alice('GET', room + '/messages?dir=b&limit=100')
  assert.deepEqual(
    chunk.filter((e) => e.type === 'm.room.message'),
    [before],
  )
})

test('exchange rejects fake actors, outsiders see no history, and disabling an account cuts off access', async (t) => {
  const { request, login, active } = fixture(t)
  const forged = await request('/chat/session', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-user-id': 'alice',
      authorization: 'Bearer alice',
    },
    body: JSON.stringify({ id: 'alice' }),
  })
  assert.equal(forged.status, 401)
  assert.equal(forged.headers.get('cache-control'), 'no-store')
  assert.ok(!('access_token' in (await forged.json())))
  const alice = await login('alice')
  const jordan = await login('jordan')
  const { room_id } = await alice('POST', 'createRoom', {})
  const path = 'rooms/' + room_id
  const { event_id } = await alice('PUT', path + '/send/m.room.message/synthetic', {
    msgtype: 'm.text',
    body: 'Private sample',
  })
  for (const endpoint of ['/event/' + event_id, '/messages?dir=b']) {
    const denied = await jordan('GET', path + endpoint, undefined, 403)
    assert.equal(denied.errcode, 'M_FORBIDDEN')
    assert.doesNotMatch(JSON.stringify(denied), /Private sample/)
  }
  assert.deepEqual((await jordan('GET', 'sync')).rooms.join, {})
  active.delete('alice')
  await alice('GET', path + '/messages?dir=b', undefined, 401)
})
