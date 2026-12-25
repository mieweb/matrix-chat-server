import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { workspaceSource } from '../examples/public-lab/workspaces.mjs'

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
