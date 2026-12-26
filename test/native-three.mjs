// Run with sh test/with-document-dbs.sh --native-three. No live cluster is touched.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { accessSync, cpSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { MongoClient } from 'mongodb'
import { CONTEXT, RECONFIRM, projectTimeline, reconfirmationFor } from '../dist/revisions.js'

const { MATRIX_CHIMERA_URI: chimera, MATRIX_MONGO_URI: mongo, SUPERCHAT_SAMPLES } = process.env
const loopback = '127.0.0.1'
const lab = 'examples/public-lab'
const engines = ['hono', 'fastify', 'meteor']
const databases = ['SQLite', 'ChimeraDB', 'MongoDB']
// Only the two short-lived collections created by our disposable DB harness.
function checkHarness() {
  const disposable =
    /^mongodb:\/\/root:[a-f0-9]{48}@127\.0\.0\.1:\d+\/matrix_tests\?authSource=admin&directConnection=true&retryWrites=false$/
  if (!disposable.test(chimera) || !disposable.test(mongo) || chimera === mongo)
    throw Error('Run sh test/with-document-dbs.sh --native-three with isolated databases')
}

// Reserve consecutive ports briefly. The TLS config generator uses the first
// three, and the last three expose the test application's loopback client APIs.
async function availablePorts() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const first = randomInt(22000, 41000)
    const servers = []
    try {
      for (let i = 0; i < 6; i++) {
        const server = createServer()
        server.listen(first + i, loopback)
        await once(server, 'listening')
        servers.push(server)
      }
      return first
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error
    } finally {
      await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
    }
  }
  throw Error('No free test port block')
}

// Whitelist environment variables. Neither the optional bridge secret nor
// Synapse's homeserver config, service credentials or runtime reach these apps.
const env = Object.fromEntries(
  ['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER', 'SHELL'].flatMap((key) =>
    process.env[key] ? [[key, process.env[key]]] : [],
  ),
)
function run(command, args, cwd, vars = env) {
  return execFileSync(command, args, {
    cwd,
    env: vars,
    encoding: 'utf8',
    timeout: 240000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function install(work, config, firstPort) {
  const {
    devDependencies: { fastify, hono, mongodb },
  } = JSON.parse(readFileSync('package.json'))
  const archive = run('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', work])
  writeFileSync(
    join(work, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { fastify, hono, mongodb, '@mieweb/matrix-chat-server': 'file:./' + archive },
    }),
  )
  const npmFlags = ['--prefer-offline', '--no-fund', '--no-audit']
  run('npm', ['install', '--ignore-scripts', ...npmFlags], work)
  for (const path of [lab, 'examples/replay', 'examples/superchat/fixtures.mjs']) {
    cpSync(path, join(work, path), {
      recursive: true,
      filter: (path) => !/(?:^|\/)(?:node_modules|local|synapse|deploy)$/.test(path),
    })
  }
  run(process.execPath, [lab + '/native/config.mjs', config, String(firstPort)], work)

  // Use the actual public Meteor entry point and the version of Node supplied
  // by its Meteor release, outside of Meteor's development server and proxy.
  const meteor = join(work, lab, 'meteor')
  run('npm', ['ci', '--ignore-scripts', ...npmFlags], meteor)
  run('meteor', ['build', join(work, 'output'), '--directory', '--server-only'], meteor)
  const runtime = run('meteor', ['node', '-p', 'process.execPath'], meteor)
  const bundle = join(work, 'output/bundle')
  assert.equal(
    run(runtime, ['--version']),
    readFileSync(join(bundle, '.node_version.txt'), 'utf8').trim(),
  )
  run('npm', ['install', '--omit=dev', ...npmFlags], join(bundle, 'programs/server'), {
    ...env,
    PATH: dirname(runtime) + ':' + env.PATH,
  })
  return { bundle, runtime }
}

function launch(executable, args, cwd, vars) {
  // Do not include backend exception bodies, URLs or environment values in test output.
  const child = spawn(executable, args, { cwd, env: { ...env, ...vars }, stdio: 'ignore' })
  const exited = once(child, 'exit')
  return {
    async wait(origin) {
      const deadline = Date.now() + 60000
      while (Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode)
          throw Error('Lab process exited before startup')
        const ready = await fetch(origin + '/_matrix/client/versions', {
          signal: AbortSignal.timeout(1500),
        }).catch(() => null)
        await ready?.body?.cancel()
        if (ready?.ok) return
        await delay(150)
      }
      throw Error('Lab endpoint did not become ready')
    },
    async stop() {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000)
      try {
        await exited
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

async function request(origin, path, body, headers = {}) {
  const method = body === undefined ? 'GET' : path.startsWith('/matrix/api/') ? 'POST' : 'PUT'
  const response = await fetch(origin + path, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(90000),
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal(response.status, 200, method + ' ' + path.split('/')[1] + ' on ' + origin)
  return response.json()
}

async function client(origin, space, id, actor) {
  const { access_token } = await request(origin, '/matrix/api/session', {
    space,
    roomId: id,
    actor,
  })
  const headers = { 'X-Lab-Id': space, authorization: 'Bearer ' + access_token }
  const room = (path, body) =>
    request(
      origin,
      '/_matrix/client/v3/rooms/' + encodeURIComponent(id) + '/' + path,
      body,
      headers,
    )
  return {
    send: (type, body) =>
      room('send/' + type + '/' + randomUUID(), body).then((result) => result.event_id),
    async until(eventId) {
      const deadline = Date.now() + 60000
      do {
        const { chunk } = await room('messages?dir=f&limit=100')
        if (!eventId || chunk.some((e) => e.event_id === eventId)) return projectTimeline(id, chunk)
        await delay(250)
      } while (Date.now() < deadline)
      throw Error('Room history did not catch up')
    },
  }
}

async function durableEvents({ sqlite, space, id, names }) {
  const key = (i) =>
    'native/' + createHash('sha256').update(space).digest('hex') + '/' + names[i] + '/rooms'
  const file = new DatabaseSync(sqlite, { readOnly: true })
  async function stored(i) {
    if (i === 0) return file.prepare('SELECT data FROM matrix_state WHERE id=?').get(key(i))
    const db = await MongoClient.connect(i === 1 ? chimera : mongo)
    try {
      return await db
        .db()
        .collection(i === 1 ? 'matrix_preview' : 'superchat_matrix_lab')
        .findOne({ _id: key(i) })
    } finally {
      await db.close()
    }
  }
  try {
    return await Promise.all(
      engines.map(async (_, i) => {
        const doc = await stored(i)
        assert.ok(doc?.data, databases[i] + ' must contain native room state')
        const room = JSON.parse(doc.data).rooms.find((r) => r.id === id)
        assert.ok(room?.graph, databases[i] + ' must contain predecessor and auth links')
        const events = new Map(room.events.map((e) => [e.event_id, e]))
        assert.equal(room.events.length, events.size)
        return events
      }),
    )
  } finally {
    file.close()
  }
}

test('native Hono, Fastify and Meteor recover a shared room after Meteor stops', async (t) => {
  checkHarness()
  const samples = resolve(SUPERCHAT_SAMPLES ?? '../ui/examples/superchat-lab/samples.mjs')
  accessSync(samples)
  const first = await availablePorts()
  const work = mkdtempDisposableSync(join(tmpdir(), 'matrix-three-'))
  const urls = engines.map((_, i) => 'http://' + loopback + ':' + (first + i + 3))
  const config = join(work.path, 'identity')
  const sqlite = join(work.path, 'native.sqlite')
  const vars = {
    MATRIX_NATIVE_CONFIG: config,
    MATRIX_LAB_SAMPLES: samples,
    NODE_ENV: 'production',
  }
  let apps, meteor
  try {
    const { bundle, runtime } = install(work.path, config, first)
    apps = launch(process.execPath, [lab + '/hosts.mjs'], work.path, {
      ...vars,
      MATRIX_HONO_PORT: String(first + 3),
      MATRIX_FASTIFY_PORT: String(first + 4),
      MATRIX_LAB_SQLITE: sqlite,
      SC_LAB_CHIMERA_URI: chimera,
    })
    async function startMeteor() {
      meteor = launch(runtime, [join(work.path, lab, 'meteor/start.cjs'), './main.js'], bundle, {
        ...vars,
        BIND_IP: loopback,
        PORT: String(first + 5),
        ROOT_URL: urls[2],
        SC_LAB_MONGO_URI: mongo,
      })
      await meteor.wait(urls[2])
    }
    await Promise.all([apps.wait(urls[0]), apps.wait(urls[1]), startMeteor()])
    t.diagnostic(
      'Packed npm started native Hono, Fastify and Meteor with independent keys and no service token.',
    )
    // Exercise the same live sync, session isolation, import/export and
    // comparison assertions used to validate a published release.
    t.diagnostic(run(process.execPath, [lab + '/parity-verify.mjs', ...urls], work.path))
    const open = (i, space) => request(urls[i], '/matrix/api/open', { space })
    const { space, rooms } = await open(0)
    assert.equal(rooms.length, 7)
    const names = []
    for (const [i, engine] of engines.entries()) {
      const host = await open(i, space)
      assert.equal(host.implementation, 'typescript')
      assert.equal(host.engine, engine)
      assert.equal(host.database, databases[i])
      names.push(host.serverName)
      assert.deepEqual(host.rooms, rooms)
    }
    assert.equal(new Set(names).size, 3)
    for (const { id } of rooms) {
      const { results } = await request(urls[0], '/matrix/api/compare', { space, roomId: id })
      assert.equal(results.length, 3)
      for (const [i, name] of names.entries()) {
        const host = results.find((r) => r.serverName === name)
        assert.equal(host.implementation, 'typescript')
        assert.equal(host.database, databases[i])
        assert.equal(host.match, true)
      }
    }
    t.diagnostic(
      'All seven native sample histories matched across SQLite, MIE ChimeraDB and MongoDB.',
    )
    const { id, people } = rooms.find((r) => r.title === 'Coffee after standup')
    const mxid = (actor) => people.find((p) => p.id === actor).mxid
    const alex = await client(urls[1], space, id, 'alex')
    const jordan = await client(urls[0], space, id, 'jordan')
    const rows = await jordan.until()
    const root = rows.find((r) => r.participantId === mxid('alex'))
    const answer = rows.find((r) => r.participantId === mxid('jordan'))
    const late = rows.find((r) => r.participantId === mxid('riley'))
    assert.equal(answer.metadata.review, 'needs_review')
    assert.equal(late.metadata.review, 'current')
    assert.ok(mxid('alex').endsWith(':' + names[1]) && mxid('jordan').endsWith(':' + names[0]))
    await meteor.stop()
    await assert.rejects(
      fetch(urls[2] + '/_matrix/client/versions', { signal: AbortSignal.timeout(2000) }),
    )
    const body = 'Want to reschedule coffee for tomorrow morning?'
    const edit = await alex.send('m.room.message', {
      body: '* ' + body,
      msgtype: 'm.text',
      'm.new_content': { body, msgtype: 'm.text', [CONTEXT]: [] },
      'm.relates_to': { rel_type: 'm.replace', event_id: root.id },
    })
    const changed = await jordan.until(edit)
    assert.equal(changed.find((r) => r.id === root.id).text, body)
    assert.equal(changed.find((r) => r.id === answer.id).metadata.review, 'needs_review')
    const proof = await jordan.send(RECONFIRM, reconfirmationFor(changed, [answer.id]))
    const reviewed = await alex.until(proof)
    assert.equal(reviewed.find((r) => r.id === answer.id).metadata.reconfirmationId, proof)
    // Riley replied after the first edit and has not confirmed this second one.
    assert.equal(reviewed.find((r) => r.id === late.id).metadata.review, 'needs_review')
    const before = (await durableEvents({ sqlite, space, id, names }))[2]
    assert.ok(!before.has(edit) && !before.has(proof))
    t.diagnostic(
      'With Meteor stopped, Fastify edited and Hono reconfirmed. MongoDB held neither new event.',
    )
    await startMeteor()
    const sam = await client(urls[2], space, id, 'sam')
    assert.deepEqual(await sam.until(proof), reviewed)
    const [one, two, three] = await durableEvents({ sqlite, space, id, names })
    assert.ok(three.has(edit) && three.has(proof))
    assert.deepEqual(one, two)
    assert.deepEqual(two, three)
    t.diagnostic(
      'Reconnected Meteor caught up automatically. All three databases have identical event IDs, senders, timestamps, membership and confirmations.',
    )
  } finally {
    await Promise.all([apps?.stop(), meteor?.stop()])
    work.remove()
  }
})
