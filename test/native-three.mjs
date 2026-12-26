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
import { createDocumentStorage, createEventStorage } from '../dist/index.js'
import {
  CONTEXT,
  RECONFIRM,
  contextFor,
  projectTimeline,
  reconfirmationFor,
} from '../dist/revisions.js'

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

async function request(origin, path, body, headers = {}, status = 200) {
  const method = body === undefined ? 'GET' : path.startsWith('/matrix/api/') ? 'POST' : 'PUT'
  const response = await fetch(origin + path, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(90000),
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal(response.status, status, method + ' ' + path.split('/')[1] + ' on ' + origin)
  return response.json()
}

async function client(origin, space, id, actor) {
  const { access_token } = await request(origin, '/matrix/api/session', {
    space,
    roomId: id,
    actor,
  })
  const headers = { 'X-Lab-Id': space, authorization: 'Bearer ' + access_token }
  const room = (path, body, status) =>
    request(
      origin,
      '/_matrix/client/v3/rooms/' + encodeURIComponent(id) + '/' + path,
      body,
      headers,
      status,
    )
  return {
    send: (type, body, status) =>
      room('send/' + type + '/' + randomUUID(), body, status).then((result) => result.event_id),
    async until(...ids) {
      const deadline = Date.now() + 60000
      do {
        const { chunk } = await room('messages?dir=f&limit=100')
        if (ids.every((id) => chunk.some((e) => e.event_id === id)))
          return projectTimeline(id, chunk)
        await delay(250)
      } while (Date.now() < deadline)
      throw Error('Room history did not catch up')
    },
  }
}

async function durableEvents({ sqlite, space, id, names }) {
  const prefix = 'native/' + createHash('sha256').update(space).digest('hex') + '/'
  const file = new DatabaseSync(sqlite, { readOnly: true })
  async function stored(i) {
    const client = i ? await MongoClient.connect(i === 1 ? chimera : mongo) : undefined
    try {
      const adapter =
        client &&
        createDocumentStorage(
          client.db().collection(i === 1 ? 'matrix_preview' : 'superchat_matrix_lab'),
        )
      const select = file.prepare('SELECT version, data FROM matrix_state WHERE id=?')
      const reads = new Set()
      const scoped = {
        async read(key) {
          if (key.startsWith(names[i] + '/event/')) reads.add(key)
          return adapter ? adapter.read(prefix + key) : select.get(prefix + key)
        },
        async compareAndSwap() {
          throw Error('Unexpected write from read-only inspection')
        },
      }
      // Read the database independently of the application and its process cache.
      const head = JSON.parse((await scoped.read(names[i] + '/rooms')).data)
      assert.equal(head.format, 'matrix.events/1')
      assert.ok(!head.pending && !head.rooms.some((r) => r.events))
      const room = await createEventStorage(scoped, names[i]).readRoom(id)
      assert.ok(room?.graph, databases[i] + ' must contain predecessor and auth links')
      const events = new Map(room.events.map((e) => [e.event_id, e]))
      assert.equal(room.events.length, events.size)
      assert.equal(reads.size, Object.keys(room.graph.links).length)
      return events
    } finally {
      await client?.close()
    }
  }
  try {
    return await Promise.all(engines.map((_, i) => stored(i)))
  } finally {
    file.close()
  }
}

const message = 'm.room.message'
const text = (body) => ({ msgtype: 'm.text', body, [CONTEXT]: [] })
const editQuestion = (alex, root, body) =>
  alex.send(message, {
    ...text('* ' + body),
    'm.new_content': text(body),
    'm.relates_to': { rel_type: 'm.replace', event_id: root.id },
  })

// Keep all three applications running. Each user reads and writes at their
// own homeserver while the lab interrupts delivery of signed room events.
async function partition(t, urls, { space, id, root, samId, clients }) {
  const [jordan, alex, sam] = clients
  const path = '/matrix/api/network'
  const address = { space, roomId: id }
  const network = (mode, i = 0) => request(urls[i], path, { ...address, mode })
  async function compare(room = address) {
    const { results } = await request(urls[0], '/matrix/api/compare', room)
    return results.filter((row) => !row.match).map((row) => row.engine)
  }
  async function restore() {
    await network('connected', 2)
    const deadline = Date.now() + 60000
    do {
      const { mode, hosts, expiresAt } = await network()
      assert.equal(mode, 'connected')
      assert.equal(expiresAt, null)
      if (hosts.length === 3 && hosts.every((h) => h.pending === 0)) {
        assert.deepEqual(await compare(), [])
        return
      }
      await delay(250)
    } while (Date.now() < deadline)
    throw Error('The three delivery queues did not drain')
  }

  await request(urls[0], path, { ...address, mode: 'mixed' }, {}, 400)
  await request(
    urls[0],
    path,
    { ...address, space: '00f' + '0'.repeat(29), mode: 'offline' },
    {},
    404,
  )
  assert.equal((await network()).mode, 'connected')
  const proxy = await client(urls[1], space, id, 'sam')
  const before = await sam.until()
  const yes = before.find((r) => r.participantId === samId)
  const stale = reconfirmationFor(before, [yes.id])
  const split = await network('meteor', 1)
  assert.ok(split.expiresAt > Date.now() && split.expiresAt <= Date.now() + 600000)
  assert.equal((await network(undefined, 2)).mode, 'meteor')
  await proxy.send(message, text('Cannot proxy through a broken link'), 409)
  await request(urls[2], path, { ...address, repair: true }, {}, 409)

  const edit = await editQuestion(alex, root, 'Can you cover my shift on Friday?')
  const changed = await jordan.until(edit)
  const reply = await jordan.send(message, {
    ...text('Friday works.'),
    [CONTEXT]: contextFor(changed, root.id),
  })
  await alex.until(reply)
  const old = await sam.send(RECONFIRM, stale)
  const pickup = await sam.send(message, {
    ...text('I’ll pick you up at ten.'),
    [CONTEXT]: contextFor(before, root.id),
  })
  const island = await sam.until(old, pickup)
  const review = (rows, id) => rows.find((row) => row.id === id).metadata.review
  assert.equal(review(island, yes.id), 'reconfirmed')
  assert.equal(review(island, pickup), 'current')
  assert.equal(
    island.find((r) => r.id === root.id).metadata.revisionId,
    stale.replies[0].context[0].revision_id,
  )
  assert.ok(!island.some((r) => r.id === reply))
  for (const user of [jordan, alex]) {
    const rows = await user.until()
    assert.equal(review(rows, yes.id), 'needs_review')
    assert.ok(!rows.some((r) => r.id === pickup))
  }
  const { hosts } = await network()
  assert.deepEqual(new Set(hosts.map((h) => h.engine)), new Set(engines))
  assert.ok(hosts.every((h) => h.mode === 'meteor' && h.pending > 0))
  assert.deepEqual(await compare(), ['meteor'])

  // A different invitation must still federate, including to isolated Meteor.
  const archive = {
    schema: 'superchat/v1',
    title: 'Independent workspace',
    participants: [{ id: 'sam', name: 'Sam' }],
    actions: [{ actorId: 'sam', command: { type: 'send', text: 'Still connected?' } }],
  }
  const other = await request(urls[2], '/matrix/api/import', { archive })
  const otherRoom = { space: other.space, roomId: other.rooms[0].id }
  assert.equal((await request(urls[0], path, otherRoom)).mode, 'connected')
  assert.deepEqual(await compare(otherRoom), [])
  await request(urls[0], path, { ...address, roomId: otherRoom.roomId, mode: 'connected' }, {}, 404)
  assert.equal((await network()).mode, 'meteor')

  await restore()
  const healed = await Promise.all(clients.map((user) => user.until(edit, reply, old, pickup)))
  for (const rows of healed) {
    assert.deepEqual(rows, healed[0])
    assert.equal(review(rows, yes.id), 'needs_review')
    assert.equal(review(rows, pickup), 'needs_review')
    assert.equal(review(rows, reply), 'current')
  }
  await sam.send(RECONFIRM, stale, 409)
  const fresh = await sam.send(RECONFIRM, reconfirmationFor(healed[2], [yes.id, pickup]))
  for (const user of clients) {
    const rows = await user.until(fresh)
    for (const answer of [yes.id, pickup]) assert.equal(review(rows, answer), 'reconfirmed')
  }
  t.diagnostic(
    'Meteor accepted local replies while Hono and Fastify exchanged an edit. After reconnect, only replies to the old wording required a fresh review. A second workspace remained connected.',
  )

  await network('offline')
  const writes = await Promise.all(clients.map((user, i) => user.send(message, text(engines[i]))))
  for (const [i, user] of clients.entries()) {
    const rows = await user.until(writes[i])
    assert.deepEqual(
      rows.filter((r) => writes.includes(r.id)).map((r) => r.id),
      [writes[i]],
    )
  }
  assert.deepEqual(new Set(await compare()), new Set(['fastify', 'meteor']))
  await restore()
  await Promise.all(clients.map((user) => user.until(...writes)))

  await network('slow')
  const start = performance.now()
  const delayed = await jordan.send(message, text('Deliver after three seconds.'))
  await Promise.all(
    [alex, sam].map(async (user) => {
      await user.until(delayed)
      assert.ok(performance.now() - start >= 2900)
    }),
  )
  await restore()
  t.diagnostic(
    'Three fully isolated hosts accepted local writes, converged without resending, and delivered delayed messages to both peers.',
  )
  // A lost queue entry cannot be fixed by flushing again. No later event
  // can trigger predecessor recovery during this explicit history check.
  assert.equal((await network('gap', 1)).mode, 'gap')
  const wording = 'Can you cover both shifts next weekend?'
  const missing = await editQuestion(alex, root, wording)
  const changedAgain = await jordan.until(missing)
  assert.equal(changedAgain.find((r) => r.id === root.id).text, wording)
  const deadline = Date.now() + 60000
  while (true) {
    const status = await network()
    if (status.missed && status.hosts.every((host) => host.pending === 0)) break
    if (Date.now() >= deadline) throw Error('Missed delivery was not acknowledged')
    await delay(100)
  }
  await network('connected')
  assert.deepEqual(await compare(), ['meteor'])
  assert.equal(review(await sam.until(), yes.id), 'reconfirmed')
  const repair = () => request(urls[1], path, { ...address, repair: true })
  assert.equal((await repair()).recovered, 1)
  const recovered = await sam.until(missing)
  assert.equal(review(recovered, yes.id), 'needs_review')
  assert.deepEqual(recovered, changedAgain)
  assert.deepEqual(await compare(), [])
  assert.equal((await repair()).recovered, 0)
  t.diagnostic(
    'With every delivery acknowledged, Meteor still lacked the final edit. An explicit signed history pull recovered it once and invalidated the prior confirmation without a further message.',
  )
}

async function membershipExercise(t, urls, space, roomId) {
  const path = '/matrix/api/network'
  let source = 0
  const command = (membership, status = 200) =>
    request(urls[source++ % 3], path, { space, roomId, membership }, {}, status)
  assert.deepEqual(await command('status'), { stage: 'empty' })
  await command('join', 409)
  await request(
    urls[1],
    path,
    { space, roomId, membership: 'create', target: '@unapproved:elsewhere.test' },
    {},
    409,
  )
  let id
  async function step(action, expected) {
    const result = await command(action)
    id ??= result.roomId
    assert.ok(id && id !== roomId)
    assert.equal(result.roomId, id)
    assert.equal(result.stage, expected)
    assert.deepEqual(await command('status'), result)
    return result
  }
  await step('create', 'created')
  await step('invite', 'invited')
  await step('join', 'joined')
  await step('leave', 'left')
  await step('invite', 'invited')
  await step('join', 'joined')
  await step('kick', 'removed')
  await step('invite', 'invited')
  await step('join', 'joined')
  const conflict = await step('conflict', 'resolved')
  assert.equal(conflict.outcome, 'kick')
  await step('invite', 'invited')
  await step('join', 'joined')
  t.diagnostic(
    'Meteor and Fastify committed competing departures. Hono saw them in the opposite order. The remaining hosts selected the same removal and Sam regained access only after a new invitation.',
  )
  t.diagnostic(
    'A new Fastify room admitted Hono, then Meteor. Meteor left, rejoined by invitation and lost read access on removal. The sample stayed separate.',
  )
}

test('native Hono, Fastify and Meteor recover after a process outage and live network partitions', async (t) => {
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
    const edit = await editQuestion(alex, root, body)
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
    await partition(t, urls, { space, id, root, samId: mxid('sam'), clients: [jordan, alex, sam] })
    await membershipExercise(t, urls, space, id)
    const [hono, fastify, meteorEvents] = await durableEvents({ sqlite, space, id, names })
    assert.deepEqual(hono, fastify)
    assert.deepEqual(hono, meteorEvents)
  } finally {
    await Promise.all([apps?.stop(), meteor?.stop()])
    work.remove()
  }
})
