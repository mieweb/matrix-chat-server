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
import { routes } from '../cli/http.mjs'
import { openProfile, digest } from '../cli/profile.mjs'
import { openRoom } from '../cli/room.mjs'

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

async function localRoom(t) {
  const options = { mode: 'anon', temporary: true, room: 'general' }
  const profile = openProfile(options)
  t.after(profile.close)
  const host = await openRoom(profile, options)
  const session = await host.session({ name: 'A' })
  const request = (path, init) =>
    new Request('http://local/_matrix/client/v3/' + path, {
      headers: { authorization: 'Bearer ' + session.access_token },
      ...init,
    })
  return { host, profile, session, request, options }
}

test('revoking a browser session also fences an outstanding sync', async (t) => {
  const { host, profile, session, request, options } = await localRoom(t)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.mock.method(host.server, 'handle', async () => {
    entered.resolve()
    await release.promise
    return Response.json({ rooms: { join: {} } })
  })
  const sync = request('sync?timeout=3000')
  const pending = routes(profile, host, options)(sync, new URL(sync.url))
  await entered.promise
  host.logout(session.credential)
  release.resolve()
  await assert.rejects(pending, { status: 401 })
})

for (const cause of ['logout', 'expiry']) {
  test('a pending write cannot commit after device ' + cause, async (t) => {
    const { host, profile, session, request, options } = await localRoom(t)
    const other = await host.session({}, host.copySession(session.credential))
    const read = profile.storage.read.bind(profile.storage)
    const key = profile.serverName + '/session/' + digest(session.access_token)
    let checks = 0
    t.mock.method(profile.storage, 'read', async (id) => {
      const row = await read(id)
      // The second token resolution is the check immediately before commit.
      if (id === key && ++checks === 2) {
        if (cause === 'logout') host.logout(session.credential)
        else
          profile.db
            .prepare('UPDATE sessions SET expires=? WHERE credential=?')
            .run(Date.now(), digest(session.credential))
      }
      return row
    })
    const room = 'rooms/' + encodeURIComponent(session.room.id)
    const send = request(room + '/send/m.room.message/late', {
      method: 'PUT',
      body: JSON.stringify({ msgtype: 'm.text', body: 'late' }),
    })
    const result = await routes(profile, host, options)(send, new URL(send.url))
    assert.equal(checks, 2)
    assert.equal(result.status, 401)
    const { chunk } = await host.matrix(other.access_token, 'GET', room + '/messages?dir=f')
    assert.ok(!chunk.some((event) => event.type === 'm.room.message'))
  })
}

for (const cause of ['logout', 'expiry', 'Matrix logout']) {
  test('journal publication rechecks device ' + cause + ' inside SQLite', async (t) => {
    const { host, profile, session, request, options } = await localRoom(t)
    const other = await host.session({}, host.copySession(session.credential))
    const { db, serverName } = profile
    const head = serverName + '/rooms'
    const version = db.prepare('SELECT version FROM matrix_state WHERE id=?')
    const before = version.get(head).version
    // End the session after all asynchronous checks and journal preparation,
    // just as the synchronous statement that would publish the journal runs.
    const statement = Object.getPrototypeOf(version)
    const run = statement.run
    let ended = false
    t.mock.method(statement, 'run', function (...args) {
      if (!ended && args[1] === head && JSON.parse(args[0]).pending) {
        ended = true
        if (cause === 'logout') host.logout(session.credential)
        else if (cause === 'Matrix logout') {
          // Matrix logout writes JSON null to just this bearer, leaving its
          // renewable launcher credential and device row intact.
          db.prepare("UPDATE matrix_state SET version=version+1, data='null' WHERE id=?").run(
            serverName + '/session/' + digest(session.access_token),
          )
        } else
          db.prepare('UPDATE sessions SET expires=0 WHERE credential=?').run(
            digest(session.credential),
          )
      }
      return run.apply(this, args)
    })
    const room = 'rooms/' + encodeURIComponent(session.room.id)
    const send = request(room + '/send/m.room.message/later', {
      method: 'PUT',
      body: JSON.stringify({ msgtype: 'm.text', body: 'later' }),
    })
    const result = await routes(profile, host, options)(send, new URL(send.url))
    assert.ok(ended)
    assert.equal(result.status, 401)
    assert.equal((await result.json()).errcode, 'M_UNKNOWN_TOKEN')
    assert.equal(version.get(head).version, before)
    const { chunk } = await host.matrix(other.access_token, 'GET', room + '/messages?dir=f')
    assert.ok(!chunk.some((event) => event.type === 'm.room.message'))
  })
}

test('filter creation checks the device at the SQLite insert', async (t) => {
  const { profile, host, session, request, options } = await localRoom(t)
  const { db, storage, serverName } = profile
  const save = storage.compareAndSwap.bind(storage)
  let key
  t.mock.method(storage, 'compareAndSwap', async (...args) => {
    if (args[0].startsWith(serverName + '/filter/')) {
      key = args[0]
      db.prepare('UPDATE sessions SET expires=0 WHERE credential=?').run(digest(session.credential))
    }
    return save(...args)
  })
  const filter = request('user/' + encodeURIComponent(session.user_id) + '/filter', {
    method: 'POST',
    body: '{}',
  })
  const result = await routes(profile, host, options)(filter, new URL(filter.url))
  assert.ok(key)
  assert.equal(result.status, 401)
  assert.equal(await storage.read(key), undefined)
})

for (const stage of ['invite', 'join']) {
  test('room setup blocks an expired device at the ' + stage + ' commit', async (t) => {
    const { host, profile, session } = await localRoom(t)
    const { db, serverName, storage } = profile
    let now = Date.now()
    const principal = { id: 'expiring', name: 'B', expiresAt: now + 1000 }
    t.mock.method(Date, 'now', () => now)
    const statement = Object.getPrototypeOf(db.prepare('SELECT 1'))
    const run = statement.run
    t.mock.method(statement, 'run', function (...args) {
      if (
        args[1] === serverName + '/rooms' &&
        JSON.parse(args[0]).pending?.some(({ value }) => value.event?.content?.membership === stage)
      )
        now = principal.expiresAt
      return run.apply(this, args)
    })
    await assert.rejects(host.session({}, undefined, false, principal), { status: 401 })
    assert.equal(now, principal.expiresAt)
    const room = await storage.readRoom(session.room.id)
    const changes = room.events
      .filter((e) => e.state_key === '@expiring:' + serverName)
      .map((e) => e.content.membership)
    assert.deepEqual(changes, stage === 'invite' ? [] : ['invite'])
  })
}

test('renewal rechecks the credential after the final room lookup', async (t) => {
  const { host, session } = await localRoom(t)
  const handle = host.server.handle
  let lookups = 0
  t.mock.method(host.server, 'handle', async (request) => {
    const result = await handle(request)
    if (new URL(request.url).pathname.endsWith('/members') && ++lookups === 2)
      host.logout(session.credential)
    return result
  })
  await assert.rejects(host.session({}, session.credential), { status: 401 })
  assert.equal(lookups, 2)
})

test('the stored device deadline and returned lifetime include room setup time', async (t) => {
  const { host, profile, session } = await localRoom(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const handle = host.server.handle
  t.mock.method(host.server, 'handle', async (request) => {
    const result = await handle(request)
    now += 50
    return result
  })
  const deadline = now + 1000
  profile.db
    .prepare('UPDATE sessions SET expires=? WHERE credential=?')
    .run(deadline, digest(session.credential))
  const renewed = await host.session({}, session.credential)
  const { expires } = profile.db
    .prepare('SELECT expires FROM devices WHERE token=?')
    .get(digest(renewed.access_token))
  assert.equal(expires, deadline)
  assert.equal(now + renewed.expires_in_ms, deadline)
  assert.ok(renewed.expires_in_ms > 0 && renewed.expires_in_ms < 1000)
})

for (const [path, method] of [
  ['/api/people', 'people'],
  ['/api/rooms', 'roomList'],
]) {
  test('revoking a browser session fences a pending ' + path + ' read', async (t) => {
    const { host, profile, session, request, options } = await localRoom(t)
    const read = host[method]
    t.mock.method(host, method, async (...args) => {
      const result = await read(...args)
      host.logout(session.credential)
      return result
    })
    const url = new URL(path, 'http://local')
    url.searchParams.set('roomId', session.room.id)
    const pending = routes(
      profile,
      host,
      options,
    )(new Request(url, { headers: request('sync').headers }), url)
    await assert.rejects(pending, { status: 401 })
  })
}
