// Opt-in drill via sh test/with-document-dbs.sh --hosts. Requires the Meteor CLI.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  copyFileSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { MongoClient } from 'mongodb'

const { MATRIX_CHIMERA_URI: uri, ...env } = process.env
const { devDependencies } = JSON.parse(readFileSync('package.json'))

// Each example resolves the packed server from a separate clean installation.
async function install(folder, archive, library, file) {
  mkdirSync(folder)
  const source = join(folder, file)
  copyFileSync(join('examples', library, file), source)
  writeFileSync(join(folder, 'package.json'), '{"private":true}')
  execFileSync(
    'npm',
    [
      'install',
      '--no-save',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      archive,
      library + '@' + devDependencies[library],
    ],
    { cwd: folder, env, stdio: 'ignore' },
  )
  return { mount: await import(source), framework: createRequire(source)(library) }
}

function account(send, session) {
  return async (method, path, body) => {
    const response = await send('/_matrix/client/v3' + path, {
      method,
      headers: {
        authorization: 'Bearer ' + session.access_token,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(response.status, 200, method + ' ' + path)
    return response.json()
  }
}

async function conversation(request, text) {
  const { room_id } = await request('POST', '/createRoom', { visibility: 'private' })
  const room = '/rooms/' + encodeURIComponent(room_id)
  const { event_id } = await request('PUT', room + '/send/m.room.message/local', {
    msgtype: 'm.text',
    body: text,
  })
  async function read() {
    const { chunk } = await request('GET', room + '/messages?dir=b&limit=1')
    assert.equal(chunk[0].event_id, event_id)
    assert.equal(chunk[0].content.body, text)
  }
  await read()
  return { room_id, read }
}

test('Fastify and Hono keep their own conversations after Meteor exits', async (t) => {
  if (
    !/^mongodb:\/\/root:[a-f0-9]{48}@127\.0\.0\.1:\d+\/matrix_tests\?authSource=admin&directConnection=true&retryWrites=false$/.test(
      uri,
    )
  )
    throw Error('Start a disposable local ChimeraDB with sh test/with-document-dbs.sh --hosts')
  const work = mkdtempDisposableSync(join(tmpdir(), 'matrix-hosts-'))
  t.after(() => work.remove())
  const archive = join(
    work.path,
    execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', work.path], {
      env,
      encoding: 'utf8',
    }).trim(),
  )
  t.diagnostic(
    'Packed server SHA-256 ' + createHash('sha256').update(readFileSync(archive)).digest('hex'),
  )
  const fast = await install(join(work.path, 'fastify'), archive, 'fastify', 'chimera.mjs')
  const hono = await install(join(work.path, 'hono'), archive, 'hono', 'server.mjs')
  const identity = {
    authenticate: (id) => (id === 'sam' ? { id } : null),
    isActive: (id) => id === 'sam',
  }
  const client = await MongoClient.connect(uri)
  t.after(() => client.close())
  const app = fast.framework()
  t.after(() => app.close())
  const chat = await fast.mount.mountChat(app, {
    serverName: 'fastify.test',
    identity,
    database: client.db(),
  })
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  const fastify = account((path, init) => fetch(origin + path, init), await chat.exchange('sam'))
  const db = new DatabaseSync(join(work.path, 'rooms.sqlite'))
  t.after(() => db.close())
  const api = new hono.framework.Hono()
  api.use('/chat/session', async (c, next) => {
    c.set('session', 'sam')
    await next()
  })
  hono.mount.mountMatrix(api, { db, serverName: 'hono.test', identity })
  const login = await api.request('/chat/session', { method: 'POST' })
  assert.equal(login.status, 200)
  const requests = [fastify, account(api.request.bind(api), await login.json())]

  // The real Meteor smoke test signals only after its DDP login and MongoDB round trip.
  const meteor = spawn('sh', ['examples/meteor/test.sh', archive], {
    env: { ...env, SUPERCHAT_SAMPLES: '', MATRIX_TEST_HOLD: '1' },
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    timeout: 120_000,
  })
  const control = meteor.stdio[3]
  const stopped = once(meteor, 'exit')
  t.after(async () => {
    if (control.writable) control.end('stop\n')
    await stopped
  })
  const [port] = await Promise.race([once(createInterface({ input: control }), 'line'), stopped])
  assert.ok(
    typeof port === 'string' && /^\d+$/.test(port),
    'Meteor smoke test did not reach its hold point',
  )
  const discover = () =>
    fetch('http://127.0.0.1:' + port + '/_matrix/client/versions', {
      signal: AbortSignal.timeout(3000),
    })
  assert.equal((await discover()).status, 200)
  const first = await Promise.all(
    requests.map((request, i) => conversation(request, 'before ' + i)),
  )
  assert.equal((await discover()).status, 200)
  t.diagnostic('All three hosts created and read a local room using their own database.')
  control.end('stop\n')
  assert.deepEqual(await stopped, [0, null])
  await assert.rejects(discover, (e) => e.cause?.code === 'ECONNREFUSED')
  t.diagnostic('Meteor exited and its HTTP listener refused connections.')
  for (const [i, request] of requests.entries()) {
    await first[i].read()
    const second = await conversation(request, 'after ' + i + ' ☕')
    const { joined_rooms } = await request('GET', '/joined_rooms')
    assert.deepEqual(joined_rooms.sort(), [first[i].room_id, second.room_id].sort())
    const host = i === 0 ? 'Fastify with ChimeraDB' : 'Hono with SQLite'
    t.diagnostic(
      host + ' read the original event, wrote and read a new room, and listed both rooms.',
    )
  }
})
