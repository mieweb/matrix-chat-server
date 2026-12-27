import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createMemoryStorage } from '../dist/index.js'
import { CONTEXT, projectTimeline } from '../dist/revisions.js'
import { host, openDatabase } from './event-worker.mjs'

function worker(t) {
  const child = fork(new URL('./event-worker.mjs', import.meta.url), {
    env: {},
    execArgv: [],
    silent: true,
    timeout: 45000,
  })
  const exit = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    await exit
  })
  return {
    exit,
    kill: () => child.kill('SIGKILL'),
    async step(expected, command = 'continue') {
      const next = once(child, 'message')
      child.send(command)
      const [message] = await Promise.race([next, exit])
      assert.equal(message?.phase, expected)
      return message.result
    },
  }
}

const text = (body) => ({ msgtype: 'm.text', body })
async function prepare(target) {
  const db = await openDatabase(target)
  try {
    const { chat, request } = host(db.storage)
    const { access_token: alex } = await chat.exchange('alex')
    const { access_token: sam, user_id } = await chat.exchange('sam')
    const { room_id } = await request(alex, 'createRoom', { invite: [user_id] })
    const room = 'rooms/' + encodeURIComponent(room_id)
    await request(sam, room + '/join', {})
    const send = room + '/send/m.room.message/'
    const { event_id } = await request(alex, send + 'question', text('Coffee?'))
    await request(sam, send + 'answer', {
      ...text('Yes'),
      'm.relates_to': { 'm.in_reply_to': { event_id } },
      [CONTEXT]: [{ event_id, revision_id: event_id }],
    })
    const edit = {
      ...text('* Cover my shift?'),
      'm.new_content': text('Cover my shift?'),
      'm.relates_to': { rel_type: 'm.replace', event_id },
    }
    const { next_batch: cursor } = await request(sam, 'sync')
    return { target, alex, sam, room, room_id, send, edit, cursor }
  } finally {
    await db.close()
  }
}

async function drill(t, target) {
  const job = await prepare(target)
  const interrupted = worker(t)
  await interrupted.step('event persisted', job)
  assert.ok(interrupted.kill())
  assert.deepEqual(await interrupted.exit, [null, 'SIGKILL'])

  // Both processes read the same unfinished journal before either can repair
  // it. Hold their first independent writes at the same CAS boundary too.
  const writers = [worker(t), worker(t)]
  await Promise.all(writers.map((w, i) => w.step('journal read', { ...job, writer: 'reply-' + i })))
  await Promise.all(writers.map((w) => w.step('before competing write')))
  const [a, b] = await Promise.all(writers.map((w) => w.step('done')))
  for (const w of writers) assert.deepEqual(await w.exit, [0, null])
  assert.deepEqual(a.retry, b.retry)
  assert.deepEqual(a.recovered, b.recovered)
  const { room_id, room, sam, alex, send, edit } = job
  const recovered = a.recovered
  const events = recovered.rooms.join[room_id].timeline.events
  assert.deepEqual(
    events.map((e) => e.event_id),
    [a.retry.event_id],
  )
  assert.deepEqual(events[0].content, edit)
  assert.deepEqual(
    recovered.account_data.events.map((e) => e.content.edit_id),
    [a.retry.event_id],
  )

  const db = await openDatabase(target)
  try {
    const deliveries = []
    const { chat, request } = host(db.storage, deliveries)
    const since = await request(sam, 'sync?since=' + recovered.next_batch)
    const replies = since.rooms.join[room_id].timeline.events
    assert.notEqual(a.message.event_id, b.message.event_id)
    assert.deepEqual(
      replies.map((e) => e.event_id).sort(),
      [a.message.event_id, b.message.event_id].sort(),
    )
    assert.deepEqual(replies.map((e) => e.content.body).sort(), ['reply-0', 'reply-1'])
    const { chunk } = await request(sam, room + '/messages?dir=f&limit=100')
    assert.deepEqual(chunk.slice(-3), [...events, ...replies])
    assert.equal(projectTimeline(room_id, chunk)[1].metadata.review, 'needs_review')
    const rows = await db.rows()
    const eventsOnDisk = rows.filter((row) => row._id.startsWith('recovery.test/event/'))
    assert.equal(eventsOnDisk.length, chunk.length)
    assert.equal(eventsOnDisk.filter((row) => row.data.includes('Cover my shift?')).length, 1)
    const head = rows.find((row) => row._id === 'recovery.test/rooms')
    assert.ok(!head.data.includes('Coffee?') && !head.data.includes('Cover my shift?'))
    assert.deepEqual(await request(alex, send + 'edit', edit), a.retry)
    const clean = await request(sam, 'sync?since=' + since.next_batch)
    assert.equal(clean.next_batch, since.next_batch)
    assert.deepEqual(clean.rooms.join, {})
    assert.deepEqual(clean.account_data.events, [])
    assert.equal(await chat.deliverPending(), 1)
    assert.equal(await chat.deliverPending(), 0)
    assert.deepEqual(
      deliveries.map((n) => n.editId),
      [a.retry.event_id],
    )
  } finally {
    await db.close()
  }
}

test('racing room indexes retain both writes and scope a repeated transaction ID per room', async () => {
  const base = createMemoryStorage()
  const { chat, request } = host(base)
  const { access_token } = await chat.exchange('alex')
  const rooms = []
  for (let i = 0; i < 2; i++) {
    const { room_id } = await request(access_token, 'createRoom', {})
    rooms.push(room_id)
  }
  const { next_batch } = await request(access_token, 'sync')
  const both = Promise.withResolvers()
  let waiting = 0
  let lost = 0
  const shared = {
    read: base.read,
    async compareAndSwap(key, version, data) {
      if (key.endsWith('/rooms') && waiting < 2) {
        if (++waiting === 2) both.resolve()
        await both.promise
        const won = await base.compareAndSwap(key, version, data)
        if (!won) lost++
        return won
      }
      return base.compareAndSwap(key, version, data)
    },
  }
  const paths = rooms.map((id) => 'rooms/' + encodeURIComponent(id) + '/send/m.room.message/same')
  const sent = await Promise.all(
    paths.map((path, i) => host(shared).request(access_token, path, text('room ' + i))),
  )
  assert.equal(lost, 1)
  assert.notEqual(sent[0].event_id, sent[1].event_id)
  const reopened = host(base).request
  const changed = await reopened(access_token, 'sync?since=' + next_batch)
  for (const [i, room] of rooms.entries()) {
    const { events } = changed.rooms.join[room].timeline
    assert.deepEqual(
      events.map((e) => e.event_id),
      [sent[i].event_id],
    )
    assert.equal(events[0].content.body, 'room ' + i)
    assert.deepEqual(await reopened(access_token, paths[i], text('retry')), sent[i])
  }
})

// A CAS exception may follow a committed write. Only an explicit false
// permits retrying a non-idempotent client POST with a new room ID.
test('a lost acknowledgement never retries room creation after the commit decision', async () => {
  for (const failAt of ['journal', 'event', 'finalize']) {
    const base = createMemoryStorage()
    let armed = false
    const { chat, request } = host({
      read: base.read,
      async compareAndSwap(key, version, data) {
        const won = await base.compareAndSwap(key, version, data)
        const phase = key.endsWith('/rooms')
          ? JSON.parse(data).pending
            ? 'journal'
            : 'finalize'
          : key.includes('/event/')
            ? 'event'
            : undefined
        if (armed && won && phase === failAt) {
          armed = false
          throw Error('Lost acknowledgement')
        }
        return won
      },
    })
    const { access_token } = await chat.exchange('alex')
    await request(access_token, 'createRoom', {})
    armed = true
    await assert.rejects(request(access_token, 'createRoom', {}), /request failed: 500/)
    assert.equal(armed, false)
    const { joined_rooms } = await host(base).request(access_token, 'joined_rooms')
    assert.equal(joined_rooms.length, 2, failAt)
  }
})

for (const [name, uri] of [
  ['SQLite'],
  ['MongoDB', process.env.MATRIX_MONGO_URI],
  ['MIE ChimeraDB', process.env.MATRIX_CHIMERA_URI],
]) {
  test(
    name + ' recovers a killed edit writer and races two processes without losing a reply',
    {
      timeout: 90000,
      skip: name !== 'SQLite' && !uri,
    },
    async (t) => {
      if (!uri) {
        const dir = mkdtempDisposableSync(join(tmpdir(), 'matrix-crash-'))
        t.after(() => dir.remove())
        return drill(t, { path: join(dir.path, 'state.sqlite') })
      }
      const target = { uri, collection: 'crash_' + randomUUID().replaceAll('-', '') }
      t.after(async () => {
        const db = await openDatabase(target)
        try {
          await db.drop()
        } finally {
          await db.close()
        }
      })
      await drill(t, target)
    },
  )
}
