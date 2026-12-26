import assert from 'node:assert/strict'
import { test } from 'node:test'
import { outbox } from '../dist/federation/outbox.js'
import { createMemoryStorage } from '../dist/storage.js'

const edu = (id) => ({
  edu_type: 'm.direct_to_device',
  content: {
    sender: '@alex:a.test',
    message_id: id,
    type: 'org.mieweb.test',
    messages: { '@sam:b.test': { PHONE: { body: 'Coffee?' } } },
  },
})

test('queue survives a restart and retries the same transaction before any later ID', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const storage = createMemoryStorage()
  const calls = []
  const worker = () =>
    outbox(storage, 'a.test', 'b.test', async (id, body) => {
      calls.push({ id, body })
      if (calls.length === 1) throw Error('Acknowledgement lost')
    })
  const first = worker()
  const original = edu('first')
  await first.enqueue('first', original)
  original.content.message_id = 'changed'
  await first.enqueue('next', edu('next'))
  assert.equal(calls.length, 0)
  await assert.rejects(first.flush(), /Acknowledgement lost/)
  assert.deepEqual(calls, [
    {
      id: 'first',
      body: { origin: 'a.test', origin_server_ts: 1000, pdus: [], edus: [edu('first')] },
    },
  ])
  t.mock.timers.tick(100)
  const second = worker()
  await second.enqueue('first', edu('retry'))
  assert.equal(await second.flush(), 2)
  assert.deepEqual(calls[1], calls[0])
  assert.equal(calls[2].id, 'next')
  await worker().enqueue('first', edu('retry-after-success'))
  assert.equal(await worker().flush(), 0)
})

test('competing workers enqueue each ID once and preserve concurrent appends during send', async () => {
  const storage = createMemoryStorage()
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const calls = []
  const worker = () =>
    outbox(storage, 'a.test', 'b.test', async (id) => {
      calls.push(id)
      if (id === 'head') {
        started.resolve()
        await resume.promise
      }
    })
  await worker().enqueue('head', edu('head'))
  const pending = worker().flush()
  await started.promise
  const ids = Array.from({ length: 8 }, (_, i) => 'item' + i)
  await Promise.all([...ids, ...ids].map((id) => worker().enqueue(id, edu(id))))
  assert.equal(await worker().flush(), 0)
  assert.deepEqual(calls, ['head'])
  resume.resolve()
  assert.equal(await pending, ids.length + 1)
  assert.deepEqual(calls.slice(1).sort(), ids)
  assert.equal(await worker().flush(), 0)
})

test('an expired lease can retry but a stale acknowledgement cannot remove a new head', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const storage = createMemoryStorage()
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const stalled = outbox(storage, 'a.test', 'b.test', async (id) => {
    started.resolve(id)
    await resume.promise
  })
  await stalled.enqueue('first', edu('first'))
  await stalled.enqueue('next', edu('next'))
  const old = stalled.flush()
  assert.equal(await started.promise, 'first')
  t.mock.timers.tick(31000)
  const calls = []
  const second = outbox(storage, 'a.test', 'b.test', async (id) => {
    calls.push(id)
    if (id === 'next') throw Error('Offline')
  })
  await assert.rejects(second.flush(), /Offline/)
  assert.deepEqual(calls, ['first', 'next'])
  resume.resolve()
  assert.equal(await old, 0)
  const third = outbox(storage, 'a.test', 'b.test', async (id) => assert.equal(id, 'next'))
  assert.equal(await third.flush(), 1)
})

test('a client retry cannot change destinations, including concurrent attempts', async () => {
  const storage = createMemoryStorage()
  const calls = []
  const worker = (origin, destination) =>
    outbox(storage, origin, destination, async (id) => calls.push([origin, destination, id]))
  const b = worker('a.test', 'b.test')
  const c = worker('a.test', 'c.test')
  await Promise.all([b.enqueue('same', edu('same')), c.enqueue('same', edu('same'))])
  await Promise.all([b.flush(), c.flush()])
  assert.equal(calls.length, 1)
  await c.enqueue('same', edu('changed'))
  await b.enqueue('same', edu('changed'))
  assert.equal(await b.flush(), 0)
  assert.equal(await c.flush(), 0)
  const other = worker('b.test', 'a.test')
  await other.enqueue('same', edu('same'))
  assert.equal(await other.flush(), 1)
  assert.deepEqual(calls[1], ['b.test', 'a.test', 'same'])
})

test('a stalled destination keeps its place while another peer drains independently', async () => {
  const storage = createMemoryStorage()
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const calls = []
  const b = outbox(storage, 'a.test', 'b.test', async (id) => {
    calls.push(id)
    started.resolve()
    await resume.promise
  })
  const c = outbox(storage, 'a.test', 'c.test', async (id) => calls.push(id))
  await b.enqueue('first', edu('first'))
  await c.enqueue('other', edu('other'))
  await b.enqueue('next', edu('next'))
  const pending = b.flush()
  await started.promise
  await c.enqueue('first', edu('rerouted'))
  assert.equal(await c.flush(), 1)
  assert.deepEqual(calls, ['first', 'other'])
  resume.resolve()
  assert.equal(await pending, 2)
  assert.deepEqual(calls, ['first', 'other', 'next'])
})

test('bound wire bytes, work per flush and total pilot deduplication history', async () => {
  const storage = createMemoryStorage()
  const queue = outbox(storage, 'a.test', 'b.test', async () => {})
  const other = outbox(storage, 'a.test', 'c.test', async () => {})
  await assert.rejects(queue.enqueue('bad/id', edu('bad')), { status: 400 })
  await assert.rejects(queue.enqueue('large', { content: '⚠'.repeat(23000) }), { status: 413 })
  for (let i = 0; i < 100; i++) await queue.enqueue(String(i), {})
  await assert.rejects(other.enqueue('new', {}), { status: 507 })
  await queue.enqueue('1', {})
  assert.equal(await queue.flush(), 50)
  assert.equal(await queue.flush(), 50)
  for (let i = 100; i < 1024; i++) {
    await queue.enqueue(String(i), {})
    if (i % 50 === 49) await queue.flush()
  }
  assert.equal(await queue.flush(), 24)
  await assert.rejects(other.enqueue('new', {}), { status: 507 })
  await queue.enqueue('1', {})
  assert.equal(await queue.flush(), 0)
})
