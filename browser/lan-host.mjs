// Requires the local Node 24 image and a packed launcher. No published ports,
// Internet route, preconfigured peer, volume containing a checkout or host keys.
import { acceptInvitation, prompts } from '../test/launcher.mjs'
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'

const docker = (args, input) =>
  execFileSync('docker', args, {
    input,
    encoding: 'utf8',
    timeout: 35000,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim()
const { version } = JSON.parse(readFileSync('package.json'))
const tarball = resolve('mxchat-' + version + '.tgz')
const net = 'chat-check-' + randomUUID()
const clients = []
const subnet = process.env.CHAT_TEST_SUBNET ?? '172.29.219'
const ip = (n) => subnet + '.' + n
function computer(n) {
  const id = docker([
    'run',
    '-d',
    '--pull=never',
    '--network',
    net,
    '--ip',
    ip(n),
    '--user',
    'node',
    '-w',
    '/tmp',
    '-v',
    tarball + ':/tmp/chat.tgz:ro',
    '-v',
    resolve('browser/lan-worker.mjs') + ':/tmp/worker.mjs:ro',
    'node:24-bookworm',
    'sleep',
    'infinity',
  ])
  clients.push(id)
  const run = (args, input) => docker(['exec', '-i', id, ...args], input)
  run(['npm', 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', './chat.tgz'])
  const cli = './node_modules/.bin/mxchat'
  const start = () =>
    docker([
      'exec',
      '-d',
      id,
      cli,
      '--anon',
      '--no-open',
      '--peer-only',
      '--address',
      ip(n),
      '--data-dir',
      'profile',
    ])
  return {
    id,
    start,
    publicCert: () => run(['cat', 'profile/lan-' + ip(n) + '.pem']),
    checkPeer: (room, address, cert) => run(['node', 'worker.mjs', 'third', room, address], cert),
    worker: (...args) => run(['node', 'worker.mjs', ...args]),
    command: (action) => JSON.parse(run([cli, action, '--data-dir', 'profile'])),
    prompt: (action, ...args) =>
      prompts(
        spawn('docker', ['exec', '-i', id, cli, action, '--data-dir', 'profile', ...args]),
        action,
      ),
  }
}
async function startAndWait(c) {
  c.start()
  for (let i = 0; i < 30; i++) {
    try {
      c.worker('ready')
      return
    } catch {
      await wait(250)
    }
  }
  throw new Error('Launcher did not start')
}
// The detached hosts run until explicitly removed, including on Ctrl+C.
let ownsNetwork = false
function cleanup() {
  if (!ownsNetwork) return
  ownsNetwork = false
  for (const command of [...clients.map((id) => ['rm', '-fv', id]), ['network', 'rm', net]]) {
    try {
      docker(command)
    } catch {
      console.error('Docker cleanup failed for', command.at(-1))
      process.exitCode = 1
    }
  }
}
for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
]) {
  process.once(signal, () => {
    cleanup()
    process.exit(code)
  })
}
try {
  docker(['network', 'create', '--internal', '--subnet', ip(0) + '/24', net])
  ownsNetwork = true
  const a = computer(2),
    b = computer(3),
    third = computer(4)
  await Promise.all([a, b].map(startAndWait))
  a.worker('init', 'Alex')
  b.worker('init', 'Sam')
  const host = a.prompt('invite', '--room', 'design')
  const room = (await host.wait(/Shared room  #design  (!\S+)\r?\n/))[1]
  const offer = (await host.wait(/Invitation  (mxchat:\/\/join#[\w-]+)\r?\n/))[1]
  a.worker('ask', room)
  const guest = b.prompt('join')
  assert.equal(await acceptInvitation(host, guest, offer), room)
  console.log('Both servers linked the invited room with its original question.')
  function drain() {
    for (const peer of [b, a]) assert.equal(peer.command('retry').state, 'linked')
  }
  drain()
  a.worker('other', room)
  third.checkPeer(room, ip(2), a.publicCert())
  await startAndWait(third)
  third.worker('isolation', ip(2))
  console.log('Private listener unreachable from third host. Nonmembers denied.')
  docker(['network', 'disconnect', net, b.id])
  a.worker('edit', room)
  b.worker('reply', room)
  assert.ok(b.command('status').pending > 0)
  console.log('Disconnected host queued a reply against the original wording.')
  docker(['network', 'connect', '--ip', ip(3), net, b.id])
  drain()
  b.worker('review', room)
  drain()
  const ids = JSON.parse(a.worker('history', room))
  assert.deepEqual(JSON.parse(b.worker('history', room)), ids)
  assert.equal(new Set(ids).size, ids.length)
  console.log(
    'Edit, review and confirmation converged.',
    ids.length,
    'identical, distinct event IDs including membership.',
  )

  // After proving that this host cannot join uninvited, admit it to the
  // existing room. Disconnect the owner and observe direct guest traffic.
  third.worker('init', 'Pat')
  const next = a.prompt('invite', '--room', room)
  const secondOffer = (await next.wait(/Invitation  (mxchat:\/\/join#[\w-]+)\r?\n/))[1]
  assert.equal(await acceptInvitation(next, third.prompt('join'), secondOffer), room)
  async function waitForHistory(client, count) {
    const deadline = Date.now() + 40000
    do {
      const events = JSON.parse(client.worker('history', room))
      if (events.length === count) return events
      await wait(400)
    } while (Date.now() < deadline)
    throw new Error('The shared histories did not converge.')
  }
  const joined = ids.length + 2
  await waitForHistory(b, joined)
  await waitForHistory(third, joined)
  docker(['network', 'disconnect', net, a.id])
  third.worker('direct', room)
  const sent = await waitForHistory(b, joined + 1)
  assert.deepEqual(await waitForHistory(third, joined + 1), sent)
  console.log('Two guests exchanged a signed message while the room owner was disconnected.')
  docker(['network', 'connect', '--ip', ip(2), net, a.id])
  assert.deepEqual(await waitForHistory(a, joined + 1), sent)
  console.log('All three hosts converged after the owner reconnected.', sent.length, 'event IDs.')
} catch (error) {
  // Do not print pairing offers, token handoffs or raw subprocess replies.
  console.error(
    error.stderr?.toString().slice(0, 520) ??
      'LAN check failed. Check Docker and the selected subnet.',
  )
  process.exitCode = 1
} finally {
  cleanup()
}
