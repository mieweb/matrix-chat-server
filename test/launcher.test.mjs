import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  CONTEXT,
  RECONFIRM,
  contextFor,
  projectTimeline,
  reconfirmationFor,
} from '../dist/revisions.js'
import { start, folder } from './launcher.mjs'

test('mode, profile and listener conflicts fail closed, temporary exit removes all files', async (t) => {
  const path = folder(t)
  const options = ['--anon', '--port', '0', '--data-dir', path]
  await assert.rejects(start(t), /Specify --anon/)
  await assert.rejects(start(t, '--anon', '--oidc', 'https://login.test'), /only one/)
  await assert.rejects(start(t, '--oidc', 'http://login.test', '--client-id', 'id'), /HTTPS issuer/)
  await assert.rejects(start(t, ...options, '--temporary'), /without --data-dir/)
  const active = await start(t, ...options)
  await assert.rejects(start(t, ...options), /Profile in use/)
  await assert.rejects(
    start(t, '--anon', '--temporary', '--port', new URL(active.origin).port),
    /Port already in use/,
  )
  const tmp = await start(t, '--anon', '--temporary', '--port', '0')
  assert.notEqual(tmp.path, path)
  assert.equal((await tmp.request('/api/info')).temporary, true)
  await tmp.stop()
  assert.ok(!existsSync(tmp.path))
  assert.ok(existsSync(join(path, 'chat.sqlite')))
  const outside = await fetch(active.origin + '/api/session', {
    method: 'POST',
    headers: { origin: 'https://other.test' },
  })
  assert.equal(outside.status, 403)
  assert.equal((await active.request('/_matrix/key/v2/server')).status, 404)
  assert.equal((await active.request('/_matrix/federation/v1/version')).status, 404)
  assert.equal((await active.request('/.well-known/matrix/server')).status, 404)
  assert.equal((await active.session({ name: '  ' })).status, 400)
  assert.ok(!active.output.includes(JSON.parse(readFileSync(join(path, 'running.json'))).owner))
})

test('same-name participants retain separate permissions, revisions and confirmations across restarts', async (t) => {
  const path = folder(t)
  const args = ['--anon', '--port', '0', '--data-dir', path, '--room', 'Engineering']
  let app = await start(t, ...args)
  const alice = await app.session({ name: 'Sam' })
  const bob = await app.session({ name: 'Sam' })
  assert.equal(bob.status, 200)
  assert.notEqual(alice.user_id, bob.user_id)
  assert.notEqual(alice.device_id, bob.device_id)
  const room = alice.room.id
  const base = '/_matrix/client/v3/rooms/' + encodeURIComponent(room)
  const events = async (user) =>
    (await app.request(base + '/messages?dir=f&limit=100', undefined, user.access_token)).chunk
  const history = async (user) => projectTimeline(room, await events(user))
  const send = (user, content, type = 'm.room.message') =>
    app.request(
      base + '/send/' + type + '/' + crypto.randomUUID(),
      content,
      user.access_token,
      'PUT',
    )
  const text = (body) => ({ msgtype: 'm.text', body })
  const question = await send(alice, text('Coffee?'))
  const before = await history(bob)
  const reply = await send(bob, {
    ...text('Yes'),
    [CONTEXT]: contextFor(before, question.event_id),
    'm.relates_to': { 'm.in_reply_to': { event_id: question.event_id } },
  })
  const edit = {
    ...text('* Lunch?'),
    'm.relates_to': { rel_type: 'm.replace', event_id: question.event_id },
    'm.new_content': text('Lunch?'),
  }
  assert.equal((await send(bob, edit)).status, 403)
  assert.equal((await send(alice, edit)).status, 200)
  const changed = await history(bob)
  assert.equal(changed[1].metadata.review, 'needs_review')
  const confirmation = reconfirmationFor(changed, [reply.event_id])
  assert.equal((await send(alice, confirmation, RECONFIRM)).status, 409)
  assert.equal((await send(bob, confirmation, RECONFIRM)).status, 200)
  const after = await history(bob)
  assert.equal(after[1].metadata.review, 'reconfirmed')
  assert.equal(after[0].revisions[0].text, 'Coffee?')
  assert.equal(after[0].time, before[0].time)
  assert.ok(after[0].editedAt > after[0].time)
  assert.equal(
    (await app.request('/_matrix/client/v3/createRoom', {}, alice.access_token)).status,
    403,
  )
  await app.stop()
  const db = new DatabaseSync(join(path, 'chat.sqlite'), { readOnly: true })
  assert.ok(
    db.prepare("SELECT count(*) AS n FROM matrix_state WHERE id LIKE '%/event/%'").get().n >= 4,
  )
  db.close()
  app = await start(t, ...args)
  const restored = await app.session({}, bob.credential)
  assert.equal(restored.user_id, bob.user_id)
  assert.equal(restored.room.id, room)
  assert.deepEqual(await history(restored), after)
  assert.equal((await app.request('/api/logout', {}, bob.credential)).status, 200)
  assert.equal((await app.session({}, bob.credential)).status, 401)
  assert.equal(
    (await app.request(base + '/messages', undefined, restored.access_token)).status,
    401,
  )
  assert.equal((await app.request(base + '/messages', undefined, bob.access_token)).status, 401)
  assert.equal((await app.session({}, alice.credential)).status, 200)
})

test('revoking a browser session also fences an outstanding sync', async (t) => {
  const app = await start(t, '--anon', '--temporary', '--port', '0')
  const a = await app.session({ name: 'A' })
  const b = await app.session({ name: 'B' })
  const sync = '/_matrix/client/v3/sync'
  const { next_batch } = await app.request(sync, undefined, a.access_token)
  const pending = app.request(
    sync + '?timeout=3000&since=' + encodeURIComponent(next_batch),
    undefined,
    a.access_token,
  )
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal((await app.request('/api/logout', {}, a.credential)).status, 200)
  const path =
    '/_matrix/client/v3/rooms/' + encodeURIComponent(b.room.id) + '/send/m.room.message/after'
  assert.equal(
    (await app.request(path, { msgtype: 'm.text', body: 'after logout' }, b.access_token, 'PUT'))
      .status,
    200,
  )
  const response = await pending
  assert.equal(response.status, 401)
  assert.ok(!response.rooms)
})
