import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual, promisify } from 'node:util'
import { acceptInvitation, binary, folder, interactive, start } from './launcher.mjs'

async function eventually(read, expected) {
  const deadline = Date.now() + 20000
  let actual
  do {
    actual = await read()
    if (isDeepStrictEqual(actual, expected)) return
    await delay(200)
  } while (Date.now() < deadline)
  assert.deepEqual(actual, expected)
}

async function installation(t, name) {
  const dir = folder(t)
  const profile = ['--data-dir', dir]
  const launch = (port) =>
    start(
      t,
      ...profile,
      '--anon',
      '--port',
      '0',
      '--peer-only',
      '--address',
      '127.0.0.1',
      '--lan-port',
      port,
    )
  let app = await launch('0')
  const port = () => /^Peer URL  https:\/\/127\.0\.0\.1:(\d+)/m.exec(app.output)[1]
  const invoke = async (args, input) => {
    const task = promisify(execFile)(process.execPath, [binary, ...args, ...profile], {
      timeout: 30000,
    })
    if (input) task.child.stdin.end(input + '\n')
    return (await task).stdout
  }
  const cli = (...args) => invoke(args)
  let session = await app.session({ name })
  const code = /Connect terminal[^\n]*?([a-f0-9]{12})/.exec(await cli('attach'))[1]
  assert.equal((await app.request('/api/terminal', { code }, session.credential)).status, 200)

  const get = (path) => app.request(path, undefined, session.access_token)
  const path = (id) => '/_matrix/client/v3/rooms/' + encodeURIComponent(id)
  const page = (id) => get(path(id) + '/messages?dir=f&limit=100')
  return {
    cli,
    paste: async (action, input) => JSON.parse(await invoke([action], input)),
    user: session.user_id,
    server: session.user_id.split(':')[1],
    prompt: (action, ...args) => interactive(t, action, ...profile, ...args),
    async restart({ move = false } = {}) {
      const previous = port()
      await app.stop()
      app = await launch(move ? '0' : previous)
      if (move && port() === previous) {
        await app.stop()
        app = await launch('0')
      }
      if (move) assert.notEqual(port(), previous)
      const restored = await app.session({}, session.credential)
      assert.equal(restored.user_id, session.user_id)
      session = restored
    },
    async stop() {
      await app.stop()
      assert.deepEqual(
        readdirSync(dir).filter((file) => file.endsWith('.sqlite')),
        ['chat.sqlite'],
      )
    },
    async rooms(...ids) {
      await eventually(async () => {
        const result = await get('/api/rooms')
        assert.equal(result.status, 200)
        return result.rooms
          .filter((room) => room.shared)
          .map((room) => room.id)
          .sort()
      }, ids.sort())
    },
    async denied(id) {
      const { status } = await page(id)
      assert.ok(status === 403 || status === 404, 'Unjoined room returned HTTP ' + status)
    },
    async deniedSend(id) {
      const { status } = await app.request(
        path(id) + '/send/m.room.message/' + crypto.randomUUID(),
        { msgtype: 'm.text', body: 'Stale send' },
        session.access_token,
        'PUT',
      )
      assert.ok(status === 403 || status === 404, 'Unjoined room accepted HTTP ' + status)
    },
    storedMessages(...bodies) {
      const db = new DatabaseSync(join(dir, 'chat.sqlite'), { readOnly: true })
      try {
        const stored = db.prepare('SELECT 1 FROM matrix_state WHERE instr(data, ?) LIMIT 1')
        return bodies.filter((body) => stored.get(body))
      } finally {
        db.close()
      }
    },
    async people(id) {
      const result = await get('/api/people?roomId=' + encodeURIComponent(id))
      assert.equal(result.status, 200)
      return result.people.map((person) => person.name).sort()
    },
    async editFirst(id, body) {
      const first = (await page(id)).chunk.find((event) => event.type === 'm.room.message')
      const result = await app.request(
        path(id) + '/send/m.room.message/' + crypto.randomUUID(),
        {
          msgtype: 'm.text',
          body: '* ' + body,
          'm.new_content': { msgtype: 'm.text', body },
          'm.relates_to': { rel_type: 'm.replace', event_id: first.event_id },
        },
        session.access_token,
        'PUT',
      )
      assert.equal(result.status, 200)
    },
    async contents(id) {
      const result = await page(id)
      assert.equal(result.status, 200)
      return result.chunk.filter((e) => e.type === 'm.room.message').map((e) => e.content.body)
    },
  }
}

async function share(host, guest, name, beforeJoin) {
  const invite = await host.prompt('invite', '--room', name)
  const offer = (await invite.wait(/Invitation  (mxchat:\/\/join#[\w-]+)\r?\n/))[1]
  await beforeJoin?.()
  const join = await guest.prompt('join')
  const id = await acceptInvitation(invite, join, offer)
  for (const command of [invite, join]) assert.equal((await command.done)[0], 0)
  return id
}

test('destructive CLI commands require an explicit target even with only one peer', async (t) => {
  const [alice, bob] = await Promise.all(['Alice', 'Bob'].map((name) => installation(t, name)))
  const room = await share(alice, bob, 'Design')
  for (const args of [
    ['remove'],
    ['remove', 'Bob'],
    ['remove', '--room', room],
    ['remove', '--member', bob.user],
    ['remove', '--room', room, '--member', ''],
    ['remove', '--room', room, '--member', bob.user, 'extra'],
    ['disconnect'],
    ['disconnect', 'typo'],
    ['disconnect', '--peer', ''],
    ['disconnect', '--peer', bob.server, 'extra'],
    ['disconnect', '--peer', bob.server, '--room', room],
    ['disconnect', '--peer', 'typo', '--peer', bob.server],
    ['decline', 'extra'],
    ['revoke'],
    ['revoke', 'id', 'extra'],
  ])
    await assert.rejects(alice.cli(...args), /Usage: mxchat/)
  assert.equal(JSON.parse(await alice.cli('status')).state, 'linked')
  assert.deepEqual(await alice.people(room), ['Alice', 'Bob'])
  await alice.cli('disconnect', '--peer', bob.server)
  assert.equal(JSON.parse(await alice.cli('status')).state, 'disabled')
})

test(
  'one server joins two rooms and hosts a third with independent membership and delivery',
  { timeout: 120000 },
  async (t) => {
    const [alice, bob, carol] = await Promise.all(
      ['Alice', 'Bob', 'Carol'].map((name) => installation(t, name)),
    )
    try {
      const design = await share(alice, bob, 'Design')
      const ops = await share(alice, bob, 'Operations')
      const travel = await share(bob, carol, 'Travel')
      assert.equal(new Set([design, ops, travel]).size, 3)
      await alice.rooms(design, ops)
      await bob.rooms(design, ops, travel)
      await carol.rooms(travel)
      await alice.denied(travel)
      await carol.denied(design)
      await carol.denied(ops)

      const states = async () => {
        const { links } = JSON.parse(await bob.cli('status'))
        return links.map((link) => [link.roomId, link.peer, link.member, link.state]).sort()
      }
      const expected = (state) =>
        [
          [design, alice.server, alice.user, state],
          [ops, alice.server, alice.user, state],
          [travel, carol.server, carol.user, 'linked'],
        ].sort()
      await assert.rejects(bob.cli('pause'))
      await eventually(states, expected('linked'))
      await bob.cli('pause', '--peer', alice.server)
      await eventually(states, expected('paused'))
      await bob.cli('talk', '--room', 'Design', 'Sketches')
      await bob.cli('talk', '--room', 'Operations', 'Schedule')
      await carol.cli('talk', '--room', 'Travel', 'Tickets')
      await eventually(() => bob.contents(travel), ['Tickets'])
      assert.deepEqual(await alice.contents(design), [])
      assert.deepEqual(await alice.contents(ops), [])

      // Keep both queues and the selected server's pause across a process restart.
      await bob.restart()
      await bob.rooms(design, ops, travel)
      await eventually(states, expected('paused'))
      await bob.cli('resume', '--peer', alice.server)
      await eventually(() => alice.contents(design), ['Sketches'])
      await eventually(() => alice.contents(ops), ['Schedule'])
      assert.deepEqual(await bob.contents(travel), ['Tickets'])

      await alice.cli('remove', '--room', 'Design', '--member', bob.user)
      await bob.rooms(ops, travel)
      await bob.denied(design)
      await alice.cli('talk', '--room', 'Operations', 'Handoff')
      await eventually(() => bob.contents(ops), ['Schedule', 'Handoff'])
      await bob.cli('talk', '--room', 'Travel', 'Passports')
      await eventually(() => carol.contents(travel), ['Tickets', 'Passports'])

      // Leave one failed transaction in the FIFO, plus one staged send
      // for each destination. Only the permanent revocation frees capacity.
      await alice.cli('pause', '--peer', bob.server)
      await bob.cli('talk', '--room', ops, 'Queued')
      assert.equal(JSON.parse(await bob.cli('retry')).pending, 1)
      await bob.cli('pause', '--peer', alice.server)
      await bob.cli('pause', '--peer', carol.server)
      await bob.cli('talk', '--room', ops, 'Staged')
      await bob.cli('talk', '--room', travel, 'Gate')
      assert.equal(JSON.parse(await bob.cli('status')).pending, 3)
      await bob.cli('disconnect', '--peer', alice.server)
      assert.equal(JSON.parse(await bob.cli('status')).pending, 1)
      await bob.restart()
      assert.deepEqual(await bob.contents(ops), ['Schedule', 'Handoff', 'Queued', 'Staged'])
      await bob.cli('resume', '--peer', carol.server)
      await eventually(() => carol.contents(travel), ['Tickets', 'Passports', 'Gate'])
      assert.equal(JSON.parse(await bob.cli('retry')).pending, 0)
    } finally {
      await Promise.all([alice.stop(), bob.stop(), carol.stop()])
    }
  },
)

test(
  'two guests keep exchanging messages after the room owner stops and one guest restarts',
  { timeout: 150000 },
  async (t) => {
    const peers = await Promise.all(['Alice', 'Bob', 'Carol'].map((name) => installation(t, name)))
    const [alice, bob, carol] = peers
    try {
      const room = await share(alice, bob, 'Design', () =>
        alice.cli('talk', '--room', 'Design', 'Initial design'),
      )
      const history = ['Initial design']
      await eventually(() => bob.contents(room), history)
      async function publish(sender, text, readers) {
        await sender.cli('talk', '--room', 'Design', text)
        history.push(text)
        await Promise.all(readers.map((peer) => eventually(() => peer.contents(room), history)))
      }
      // The later join must verify a message signed by another guest in the backfill.
      await publish(bob, 'First sketch', [alice, bob])
      const privateRoom = await share(alice, bob, 'Operations')
      await alice.cli('talk', '--room', 'Operations', 'Separate budget')
      await eventually(() => bob.contents(privateRoom), ['Separate budget'])
      assert.equal(await share(alice, carol, room), room)
      await carol.rooms(room)
      await carol.denied(privateRoom)
      for (const peer of peers) {
        await eventually(() => peer.people(room), ['Alice', 'Bob', 'Carol'])
        await eventually(() => peer.contents(room), history)
      }
      await publish(carol, 'Second sketch', peers)

      await alice.stop()
      await publish(bob, 'Compare the sketches', [bob, carol])
      await carol.restart()
      await carol.rooms(room)
      assert.deepEqual(await carol.contents(room), history)
      await publish(carol, 'Use the first sketch', [bob, carol])

      await alice.restart()
      await eventually(() => alice.contents(room), history)
      await alice.cli('remove', '--room', 'Design', '--member', bob.user)
      await bob.rooms(privateRoom)
      await bob.denied(room)
      await eventually(() => carol.people(room), ['Alice', 'Carol'])
      await publish(carol, 'Final design', [alice, carol])

      // A new guest can verify Bob’s earlier signatures but cannot select
      // him as a peer or read the other room he still shares with Alice.
      const dave = await installation(t, 'Dave')
      peers.push(dave)
      assert.equal(await share(alice, dave, room), room)
      await dave.rooms(room)
      await dave.denied(privateRoom)
      await assert.rejects(dave.cli('pause', '--peer', bob.server))
      const active = [alice, carol, dave]
      for (const peer of active) {
        await eventually(() => peer.people(room), ['Alice', 'Carol', 'Dave'])
        await eventually(() => peer.contents(room), history)
      }
      await alice.editFirst(room, 'Revised design')
      history.push('* Revised design')
      await eventually(() => dave.contents(room), history)
      await publish(dave, 'Reviewed the revision', active)
      await bob.denied(room)
      assert.deepEqual(await bob.contents(privateRoom), ['Separate budget'])
    } finally {
      await Promise.all(peers.map((peer) => peer.stop()))
    }
  },
)

test(
  'renewing a changed peer address once restores both rooms on the same servers',
  { timeout: 90000 },
  async (t) => {
    const [alice, bob] = await Promise.all(['Alice', 'Bob'].map((name) => installation(t, name)))
    try {
      const design = await share(alice, bob, 'Design')
      const ops = await share(alice, bob, 'Operations')
      const ids = [design, ops].sort()
      const links = async (peer) => JSON.parse(await peer.cli('status')).links
      const previous = (await links(alice))[0].endpoint
      await bob.restart({ move: true })
      assert.deepEqual(
        (await links(bob)).map((link) => link.state),
        ['address-changed', 'address-changed'],
      )
      await alice.cli('talk', '--room', design, 'New drawing')
      await alice.cli('talk', '--room', ops, 'New schedule')

      // Approve the new address for the same signing key through one room.
      // Keep both signed codes and the confirmation out of the argument list.
      const offer = JSON.parse(await alice.cli('pair', '--room', design))
      const answer = await bob.paste('connect', offer.code)
      const agreed = await alice.paste('accept', answer.code)
      assert.ok(agreed.fingerprint === answer.fingerprint)
      assert.notEqual(agreed.endpoint, previous)
      await bob.paste('approve', answer.fingerprint)
      await alice.paste('approve', agreed.fingerprint)
      await eventually(() => bob.contents(design), ['New drawing'])
      await eventually(() => bob.contents(ops), ['New schedule'])

      await bob.restart()
      await alice.restart()
      for (const peer of [alice, bob]) {
        await peer.rooms(design, ops)
        await eventually(
          async () =>
            (await links(peer))
              .filter((link) => link.state === 'linked')
              .map((link) => link.roomId)
              .sort(),
          ids,
        )
      }
      assert.deepEqual(
        (await links(alice)).map((link) => link.endpoint),
        [agreed.endpoint, agreed.endpoint],
      )
      await bob.cli('talk', '--room', design, 'Approved')
      await bob.cli('talk', '--room', ops, 'Confirmed')
      await eventually(() => alice.contents(design), ['New drawing', 'Approved'])
      await eventually(() => alice.contents(ops), ['New schedule', 'Confirmed'])
    } finally {
      await Promise.all([alice.stop(), bob.stop()])
    }
  },
)

function retiredIntroduction({ missedPredecessor }) {
  return async (t) => {
    const peers = await Promise.all(['Alice', 'Bob', 'Carol'].map((name) => installation(t, name)))
    const [alice, bob, carol] = peers
    try {
      const design = await share(alice, bob, 'Design')
      await share(alice, carol, design)
      await eventually(() => bob.people(design), ['Alice', 'Bob', 'Carol'])
      const ops = await share(carol, bob, 'Operations')
      const retry = async (peer) => JSON.parse(await peer.cli('retry'))
      await eventually(async () => (await retry(bob)).pending, 0)

      // The first delivery reaches Bob's FIFO and fails at Carol. Pausing
      // Bob's side keeps the next two deliveries staged in the room store.
      await carol.cli('pause', '--peer', bob.server)
      await bob.cli('talk', '--room', design, 'First sketch')
      const blocked = await retry(bob)
      assert.equal(blocked.links.find((link) => link.roomId === ops).state, 'blocked')
      assert.equal(blocked.pending, 1)
      await bob.cli('pause', '--peer', carol.server)
      await bob.cli('talk', '--room', design, 'Second sketch')
      await bob.cli('talk', '--room', ops, 'Schedule')
      assert.equal((await retry(bob)).pending, 3)
      await eventually(() => alice.contents(design), ['First sketch', 'Second sketch'])
      await bob.stop()

      const reviewed = ['First sketch', 'Second sketch', 'Review before removal']
      if (missedPredecessor) {
        // Carol's message reaches Alice but cannot reach Bob. The removal
        // therefore refers to an event Bob never received.
        await carol.cli('talk', '--room', design, 'Review before removal')
        assert.equal((await retry(carol)).pending, 1)
        await eventually(() => alice.contents(design), reviewed)
      }
      await alice.cli('remove', '--room', design, '--member', bob.user)
      await eventually(() => carol.people(design), ['Alice', 'Carol'])
      if (missedPredecessor) await eventually(async () => (await retry(carol)).pending, 0)
      else await retry(carol)
      await bob.restart()
      await bob.rooms(ops)
      await bob.denied(design)
      await eventually(async () => (await retry(bob)).pending, 1)
      await carol.cli('resume', '--peer', bob.server)
      await bob.cli('resume', '--peer', carol.server)
      await bob.cli('talk', '--room', ops, 'Handoff')
      await eventually(async () => (await retry(bob)).pending, 0)
      await eventually(() => carol.contents(ops), ['Schedule', 'Handoff'])

      if (!missedPredecessor) return
      await alice.cli('talk', '--room', design, 'After removal')
      await eventually(async () => (await carol.contents(design)).at(-1), 'After removal')
      // Check the offline database before reopening Bob's exclusive profile.
      await bob.stop()
      assert.deepEqual(
        bob.storedMessages('First sketch', 'Review before removal', 'After removal'),
        ['First sketch'],
      )
      await bob.restart()
      await bob.rooms(ops)
      await bob.denied(design)
      await bob.deniedSend(design)

      // A new owner-approved invitation authorizes a fresh join.
      assert.equal(await share(alice, bob, design, () => bob.denied(design)), design)
      await bob.rooms(design, ops)
      const history = [...reviewed, 'After removal']
      await eventually(() => bob.contents(design), history)
      await bob.cli('talk', '--room', design, 'Back by invitation')
      await eventually(() => alice.contents(design), [...history, 'Back by invitation'])
      await eventually(async () => (await retry(bob)).pending, 0)
      assert.deepEqual(await carol.contents(ops), ['Schedule', 'Handoff'])
    } finally {
      await Promise.all(peers.map((peer) => peer.stop()))
    }
  }
}

test(
  'a retired introduction cannot strand deliveries to the same peer in another room',
  { timeout: 120000 },
  retiredIntroduction({ missedPredecessor: false }),
)

test(
  'a retired introduction recovers after the removed server missed a predecessor offline',
  { timeout: 120000 },
  retiredIntroduction({ missedPredecessor: true }),
)
