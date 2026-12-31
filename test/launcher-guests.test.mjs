import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { request } from 'node:https'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { invitations, runningServer } from '../cli/terminal.mjs'
import { binary, folder, start } from './launcher.mjs'

test('one-use invitations expire and can be revoked independently', async () => {
  const joinRoom = () => 'joined'
  let now = 0
  const invites = invitations(() => now)
  const first = invites.issue()
  const other = invites.issue()
  invites.revoke(first.id)
  await assert.rejects(invites.redeem(first.code, joinRoom), /revoked/)
  const setup = Promise.withResolvers()
  const pending = invites.redeem(other.code, () => setup.promise)
  await assert.rejects(invites.redeem(other.code, joinRoom), /already used/)
  setup.reject(new Error('Room setup interrupted'))
  await assert.rejects(pending, /interrupted/)
  assert.equal(await invites.redeem(other.code, joinRoom), 'joined')
  await assert.rejects(invites.redeem(other.code, joinRoom), /already used/)
  const last = invites.issue()
  now += 300000
  await assert.rejects(invites.redeem(last.code, joinRoom), /expired/)
  const cancelled = invites.issue()
  await assert.rejects(
    invites.redeem(cancelled.code, () => invites.revoke(cancelled.id)),
    /revoked/,
  )
  assert.throws(() => invites.check(cancelled.code), /revoked/)
})

test('the owner hint accepts the normalized HTTP port 80 URL only on loopback', (t) => {
  const dir = folder(t)
  const hint = (url) => {
    writeFileSync(join(dir, 'running.json'), JSON.stringify({ url, owner: 'a'.repeat(43) }))
    return runningServer(dir).url
  }
  assert.equal(hint('http://127.0.0.1/'), 'http://127.0.0.1/')
  for (const url of ['https://127.0.0.1/', 'http://127.0.0.1.evil/', 'http://127.0.0.1/path'])
    assert.throws(() => hint(url), /Invalid local server address/)
})

test('terminal room selection includes previous local memberships for this account only', async (t) => {
  const dir = folder(t)
  const settings = ['--data-dir', dir, '--anon', '--port', '0']
  const command = (...args) =>
    execFileSync(process.execPath, [binary, ...args, '--data-dir', dir], { encoding: 'utf8' })
  const archive = await start(t, ...settings, '--room', 'archive')
  command('attach', '--name', 'Alex')
  const archived = await archive.session({ name: 'Alexandra' })
  await archive.stop()
  const app = await start(t, ...settings)
  const other = await app.session({ name: 'Other' })
  assert.deepEqual(command('rooms').trim().split('\n'), [
    '#general  ' + other.room.id,
    '#archive  ' + archived.room.id,
  ])
  assert.match(command('who', '--room', 'archive'), /Alexandra/)
  assert.match(command('who', '--room', archived.room.id), /Alexandra/)
  assert.doesNotMatch(command('who'), /Alexandra/)
  command('attach', '--name', 'Sam')
  assert.doesNotMatch(command('rooms'), /#archive/)
})

test('only local owner can grant an invited browser access, scoped to one room and origin', async (t) => {
  const path = folder(t)
  const flags = [
    '--anon',
    '--link-previews',
    '--port',
    '0',
    '--lan',
    '--address',
    '127.0.0.1',
    '--lan-port',
    '0',
    '--data-dir',
    path,
  ]
  const command = (...args) =>
    execFileSync(process.execPath, [binary, ...args, '--data-dir', path], { encoding: 'utf8' })
  const site = await start(t, ...flags)
  function remote(site, route, body, token) {
    const origin = /^LAN URL\s+(https:\/\/127.0.0.1:\d+)/m.exec(site.output)[1]
    return new Promise((resolve, reject) => {
      const req = request(
        origin + route,
        {
          method: body ? 'POST' : 'GET',
          ca: readFileSync(join(path, 'lan-127.0.0.1.pem')),
          headers: {
            origin,
            'content-type': 'application/json',
            ...(token && { authorization: 'Bearer ' + token }),
          },
        },
        (res) => {
          let data = ''
          res.on('data', (chunk) => {
            data += chunk
          })
          res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(data) }))
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })
  }
  const api = '/api/session'
  const alice = await site.session({ name: 'Sam' })
  assert.equal(
    (await site.request('/api/command', { action: 'share' }, alice.credential)).status,
    403,
  )
  command('attach', '--name', 'Alex')
  assert.match(command('rooms'), /#general/)
  assert.match(command('who'), /Sam/)
  const revokeId = /mxchat revoke (\w+)/.exec(command('share'))[1]
  assert.match(command('revoke', revokeId), /Invitation revoked/)
  const link = command('share')
  const invite = /#invite=([\w-]+)/.exec(link)[1]
  assert.equal((await remote(site, api, { name: 'Sam' })).status, 403)
  const guest = await remote(site, api, { name: 'Sam', invite })
  assert.equal(guest.status, 200)
  assert.notEqual(guest.user_id, alice.user_id)

  // A host opting in to URL lookups does not grant that privilege to LAN guests.
  const capabilities = '/_matrix/client/v3/capabilities'
  const local = await site.request(capabilities, undefined, alice.access_token)
  assert.equal(local.status, 200)
  assert.equal(local.capabilities['m.preview_url'].enabled, true)
  assert.equal((await remote(site, '/api/info')).linkPreviews, false)
  const preview = '/_matrix/client/v1/media/preview_url?url=https://docs.example/guide'
  for (const route of [capabilities, preview]) {
    const denied = await remote(site, route, undefined, guest.access_token)
    assert.equal(denied.status, 403)
    assert.equal(denied.errcode, 'M_FORBIDDEN')
  }

  assert.equal((await remote(site, api, { name: 'Sam', invite })).status, 403)
  assert.equal(
    (await remote(site, '/api/command', { action: 'who' }, guest.credential)).status,
    404,
  )
  assert.equal((await remote(site, api, {}, alice.credential)).status, 401)
  assert.equal((await site.session({}, guest.credential)).status, 401)
  await site.stop()
  const resumed = await start(t, ...flags)
  const renewed = await remote(resumed, api, {}, guest.credential)
  assert.equal(renewed.status, 200)
  assert.equal(renewed.user_id, guest.user_id)
  assert.equal(renewed.room.id, guest.room.id)
  const sync = await remote(resumed, '/_matrix/client/v3/sync', undefined, renewed.access_token)
  assert.equal(sync.status, 200)
  assert.deepEqual(Object.keys(sync.rooms.join), [guest.room.id])
  await resumed.stop()
  const other = await start(t, ...flags, '--room', 'another')
  assert.equal((await remote(other, api, {}, guest.credential)).status, 401)
  assert.equal(
    (await remote(other, '/_matrix/client/v3/sync', undefined, guest.access_token)).status,
    401,
  )
})
