import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { workspaceJobs, workspaceSource } from '../examples/public-lab/workspaces.mjs'

function workspace(space, hours = 24) {
  return { space, rooms: [{ expires: Date.now() + hours * 3600000 }] }
}

test('provisions concurrent visitors in FIFO order with just one spare', async () => {
  let count = 0
  let active = 0
  const take = workspaceSource(async () => {
    assert.equal(active++, 0)
    const next = workspace(++count)
    await tick()
    active--
    return next
  }, true)
  await tick()
  assert.equal(count, 1)
  const spaces = await Promise.all([take(), take(), take()])
  assert.deepEqual(
    spaces.map((item) => item.space),
    [1, 2, 3],
  )
  await tick()
  assert.equal(count, 4)
  assert.equal((await take()).space, 4)
  await tick()
  assert.equal(count, 5)
})

test('imports never consume or replenish the prepared sample', async () => {
  const calls = []
  const take = workspaceSource((...args) => workspace(calls.push(args)), true)
  const archive = { title: 'Lunch' }
  assert.equal((await take(archive)).space, 2)
  await tick()
  assert.deepEqual(calls, [[], [archive]])
  assert.equal((await take()).space, 1)
  await tick()
  assert.deepEqual(calls, [[], [archive], []])
})

test('discards a prepared sample with less than 23 hours left', async () => {
  let count = 0
  const take = workspaceSource(() => workspace(++count, count === 1 ? 22 : 24), true)
  assert.equal((await take()).space, 2)
  await tick()
  assert.equal(count, 3)
})

test('a failed warm-up waits for demand, retries once and then refills', async () => {
  let count = 0
  const take = workspaceSource(async () => {
    if (++count === 1) throw new Error('offline')
    return workspace(count)
  }, true)
  await tick()
  assert.equal(count, 1)
  assert.equal((await take()).space, 2)
  await tick()
  assert.equal(count, 3)
})

test('without preparation only requested work runs, even after an error', async () => {
  let count = 0
  const take = workspaceSource(() => {
    if (++count === 1) throw new Error('offline')
    return workspace(count)
  })
  await tick()
  assert.equal(count, 0)
  const [failed, next] = [take(), take()]
  await assert.rejects(failed, /offline/)
  assert.equal((await next).space, 2)
  await tick()
  assert.equal(count, 2)
})

test('slow requests return a single bounded job and reject expired, mixed and cross-action polls', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
  const submit = workspaceJobs()
  let starts = 0
  const deferred = Promise.withResolvers()
  const start = () => {
    starts++
    return deferred.promise
  }
  const initial = submit('import', { archive: {} }, start)
  t.mock.timers.tick(4001)
  const accepted = await initial
  assert.equal(accepted.status, 202)
  assert.equal(accepted.headers.get('retry-after'), '2')
  const poll = await accepted.json()
  assert.match(poll.pending, /^[A-Za-z0-9_-]{43}$/)
  assert.equal((await submit('open', poll, start)).status, 404)
  assert.equal((await submit('import', { ...poll, archive: {} }, start)).status, 400)
  assert.equal((await submit('import', { pending: null }, start)).status, 400)
  assert.equal((await submit('import', { pending: 'unknown' }, start)).status, 404)
  assert.deepEqual(await (await submit('import', poll, start)).json(), poll)
  deferred.resolve(Response.json({ space: 'result' }))
  await tick()
  assert.deepEqual(await (await submit('import', poll, start)).json(), { space: 'result' })
  assert.equal((await submit('import', poll, start)).status, 404)
  assert.equal(starts, 1)

  const expired = submit('open', {}, () => new Promise(() => {}))
  t.mock.timers.tick(4001)
  const token = await (await expired).json()
  t.mock.timers.tick(300001)
  assert.equal((await submit('open', token, start)).status, 404)
  assert.equal(starts, 1)
})

test('ready workspaces and errors keep their status, and a failed job leaks no details', async (t) => {
  const submit = workspaceJobs()
  assert.equal(
    (await submit('open', {}, async () => Response.json({ space: 'instant' }))).status,
    200,
  )
  assert.equal(
    (await submit('import', {}, async () => new Response(null, { status: 400 }))).status,
    400,
  )
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const deferred = Promise.withResolvers()
  const initial = submit('import', {}, () => deferred.promise)
  t.mock.timers.tick(4001)
  const poll = await (await initial).json()
  deferred.reject(new Error('sensitive text'))
  await tick()
  const failure = await submit('import', poll, () => assert.fail('repeated import'))
  assert.equal(failure.status, 503)
  assert.doesNotMatch(await failure.text(), /sensitive/)
})
