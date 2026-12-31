import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { binary, folder, interactive, start } from './launcher.mjs'

const network = ['--address', '127.0.0.1', '--lan-port', '0']
const settings = (dir) => ['--anon', '--data-dir', dir, '--port', '0']
const messages = (id) => '/_matrix/client/v3/rooms/' + encodeURIComponent(id)
const offer = /Invitation  (mxchat:\/\/join#[\w-]+)\r?\n/
async function attach(app, name) {
  const session = await app.request('/api/session', { name })
  const code = (await app.wait(/Connect terminal[^\n]*?([a-f0-9]{12})/))[1]
  assert.equal((await app.request('/api/terminal', { code }, session.credential)).status, 200)
  return session
}
async function send(app, session, id, body) {
  const result = await app.request(
    messages(id) + '/send/m.room.message/' + crypto.randomUUID(),
    { msgtype: 'm.text', body },
    session.access_token,
    'PUT',
  )
  assert.equal(result.status, 200)
  return result.event_id
}
async function history(app, session, id, expected) {
  const until = Date.now() + 20000
  do {
    const page = await app.request(
      messages(id) + '/messages?dir=f&limit=100',
      undefined,
      session.access_token,
    )
    assert.equal(page.status, 200)
    const ids = page.chunk.filter((e) => e.type === 'm.room.message').map((e) => e.event_id)
    if (ids.length >= expected.length) return assert.deepEqual(ids, expected)
    await delay(200)
  } while (Date.now() < until)
  assert.fail('Missing shared events')
}

test(
  'join starts a server, copies only the invited room and delivers offline messages after restart',
  { timeout: 90000 },
  async (t) => {
    const a = folder(t),
      b = folder(t)
    const host = await interactive(t, 'invite', ...settings(a), ...network, '--room', 'Design')
    const hostPort = (await host.wait(/Peer URL  https:\/\/127\.0\.0\.1:(\d+)/))[1]
    const alice = await attach(host, 'Alice')
    const invite = (await host.wait(offer))[1]
    const listing = await host.request('/api/rooms', undefined, alice.access_token)
    const id = listing.focus
    assert.ok(
      id && listing.rooms.some((room) => room.id === id && room.shared && room.name === 'Design'),
    )
    await send(host, alice, alice.room.id, 'Private')
    const first = await send(host, alice, id, 'Before the invitation was accepted')
    const guest = await interactive(t, 'join', ...settings(b), ...network)
    const guestPort = (await guest.wait(/Peer URL  https:\/\/127\.0\.0\.1:(\d+)/))[1]
    const bob = await attach(guest, 'Bob')
    await guest.wait(/Paste invitation:/)
    guest.write(invite)
    await guest.wait(/Type send/)
    guest.write('send')
    await guest.wait(/Type allow/)
    guest.write('allow')
    const fingerprint = /Fingerprint  ([0-9a-f-]+)\r?\n/
    assert.ok((await guest.wait(fingerprint))[1] === (await host.wait(fingerprint))[1])
    guest.write('yes')
    await guest.wait(/Waiting for both approvals/)
    assert.equal((await guest.request('/api/rooms', undefined, bob.access_token)).rooms.length, 1)
    host.write('yes')
    for (const app of [host, guest]) assert.equal((await app.wait(/Linked  (!\S+)\r?\n/))[1], id)
    await host.stop()
    await history(guest, bob, id, [first])
    const reply = await send(guest, bob, id, 'While the host was away')
    await guest.stop()
    const restart = (dir, port) =>
      start(t, ...settings(dir), '--peer-only', '--address', '127.0.0.1', '--lan-port', port)
    const copy = await restart(b, guestPort)
    const local = await copy.session({}, bob.credential)
    assert.deepEqual(
      local.rooms.map((r) => r.id),
      [bob.room.id, id],
    )
    await history(copy, local, id, [first, reply])
    const original = await restart(a, hostPort)
    const remote = await original.session({}, alice.credential)
    await history(original, remote, id, [first, reply])
    await copy.stop()
    await original.stop()
  },
)

test(
  'invite reuses a running private server, preserves its sign-in mode and reopens a pending room',
  { timeout: 45000 },
  async (t) => {
    const dir = folder(t)
    const app = await start(t, ...settings(dir), '--room', 'Notes')
    const args = ['--data-dir', dir]
    const cli = (...argv) => promisify(execFile)(process.execPath, [binary, ...argv, ...args])
    await assert.rejects(
      cli('invite', '--oidc', 'https://example.org', '--client-id', 'client'),
      /Sign-in settings differ/,
    )
    assert.equal((await app.request('/api/info')).pairing, false)
    await assert.rejects(
      cli('invite', '--link-previews'),
      /Restart the server with --link-previews/,
    )
    const invite = () => interactive(t, 'invite', ...args, ...network, '--room', 'Team')
    const first = await invite()
    assert.equal(first.origin, app.origin)
    const alice = await attach(first, 'Alice')
    await first.wait(offer)
    const rooms = () => app.request('/api/rooms', undefined, alice.access_token)
    const pending = (await rooms()).focus
    assert.ok(pending)
    await first.stop()
    await assert.rejects(cli('invite', '--lan-port', '1'), /Network settings differ/)
    await assert.rejects(cli('invite', '--address', '203.0.113.7'), /Select one local private/)
    await assert.rejects(cli('invite', '--room', 'Notes'), /That room is private/)
    const next = await invite()
    await next.wait(offer)
    assert.equal((await rooms()).focus, pending)
    await next.stop()
    const { stdout } = await cli('rooms')
    assert.equal(stdout.split('\n').filter((line) => line.startsWith('#Team ')).length, 1)
    const wrong = await interactive(t, 'join', ...args)
    await wrong.wait(/Paste invitation:/)
    wrong.write('https://127.0.0.1/#invite=browser')
    await wrong.wait(/Browser guest links/)
    assert.equal((await wrong.done)[0], 1)
    await app.stop()
    await assert.rejects(cli('join'), /specify --anon or --oidc/)
  },
)

test('a rejected stale owner hint can restart only an unlocked profile', async (t) => {
  const dir = folder(t)
  const file = join(dir, 'running.json')
  const app = await start(t, ...settings(dir))
  const old = JSON.parse(readFileSync(file))
  const other = await start(t, ...settings(folder(t)))
  const stale = () => writeFileSync(file, JSON.stringify({ ...old, url: other.origin + '/' }))
  const run = (...args) =>
    promisify(execFile)(process.execPath, [binary, 'join', '--no-open', '--data-dir', dir, ...args])
  await assert.rejects(
    run('--anon', '--port', new URL(other.origin).port, ...network),
    /running server uses a different --port/,
  )
  assert.equal((await app.request('/api/info')).pairing, false)
  stale()
  await assert.rejects(run('--anon', '--port', '0', ...network), /Profile in use/)
  await app.stop()
  stale()
  await assert.rejects(run(), /specify --anon or --oidc/)
  const restarted = await interactive(
    t,
    'join',
    '--anon',
    '--data-dir',
    dir,
    '--port',
    new URL(app.origin).port,
    ...network,
  )
  assert.equal(restarted.origin, app.origin)
  await restarted.wait(/Connect terminal/)
  assert.equal((await other.request('/api/info')).pairing, false)
})

test(
  'unsolicited approvals are discarded and consent requires one fresh line',
  { timeout: 30000 },
  async (t) => {
    const host = await interactive(t, 'invite', ...settings(folder(t)), ...network)
    await attach(host, 'Alex')
    const invite = (await host.wait(offer))[1]
    // While the owner waits for a guest, never bank a future approval.
    host.write('yes')
    const attempt = async () => {
      const session = await interactive(t, 'join', ...settings(folder(t)), ...network)
      await attach(session, 'Sam')
      await session.wait(/Paste invitation:/)
      session.write(invite)
      await session.wait(/Type send/)
      return session
    }
    for (const paste of ['send\nyes', '\x1b[200~send\x1b[201~']) {
      const session = await attempt()
      session.write(paste)
      await session.wait(/Invitation cancelled/)
      assert.equal((await session.done)[0], 1)
    }
    const session = await attempt()
    session.write('send')
    await session.wait(/Type allow/)
    session.write('allow')
    await host.wait(/Type yes only/)
    host.write('no')
    await host.wait(/Invitation cancelled/)
    assert.equal((await host.done)[0], 1)
    await session.stop()
  },
)

test(
  'pasting several lines cannot approve a join or let an old prompt cancel its replacement',
  { timeout: 45000 },
  async (t) => {
    const dir = folder(t)
    const host = await interactive(t, 'invite', ...settings(folder(t)), ...network)
    await attach(host, 'Alex')
    const invitation = (await host.wait(offer))[1]
    const guest = await start(t, ...settings(dir))
    const args = ['--data-dir', dir]
    const cli = (...argv) => promisify(execFile)(process.execPath, [binary, ...argv, ...args])
    const attempt = await interactive(t, 'join', ...args, ...network)
    await attach(attempt, 'Sam')
    await attempt.wait(/Paste invitation:/)
    attempt.write(invitation + '\nsend\nyes')
    await attempt.wait(/Type send/)
    assert.equal(JSON.parse((await cli('status')).stdout).state, 'confirm')
    await cli('decline')
    const replacement = await interactive(t, 'invite', ...args)
    await replacement.wait(offer)
    attempt.write('no')
    assert.equal((await attempt.done)[0], 1)
    assert.equal(JSON.parse((await cli('status')).stdout).state, 'offering')
    await replacement.stop()
    await guest.stop()
    await host.stop()
  },
)

test(
  'declining owner introductions sends no answer and leaves the host invitation open',
  { timeout: 30000 },
  async (t) => {
    const hostDir = folder(t)
    const host = await interactive(
      t,
      'invite',
      ...settings(hostDir),
      ...network,
      '--room',
      'Project',
    )
    await attach(host, 'Alex')
    const code = (await host.wait(offer))[1]
    const guest = await interactive(t, 'join', ...settings(folder(t)), ...network)
    await attach(guest, 'Sam')
    await guest.wait(/Paste invitation:/)
    guest.write(code)
    await guest.wait(/Type send/)
    guest.write('send')
    await guest.wait(/Type allow/)
    guest.write('no')
    assert.equal((await guest.done)[0], 1)
    const status = await promisify(execFile)(process.execPath, [
      binary,
      'status',
      '--data-dir',
      hostDir,
    ])
    assert.equal(JSON.parse(status.stdout).state, 'offering')
    await host.stop()
  },
)
