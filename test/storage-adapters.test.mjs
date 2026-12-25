import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createDocumentStorage } from '../dist/document.js'
import { createSQLiteStorage } from '../dist/sqlite.js'

async function exercise(first, second, key) {
  assert.equal(await first.read(key), undefined)
  assert.equal(await second.compareAndSwap(key, 1, 'missing'), false)
  let saved
  for (const version of [0, 1, 2]) {
    const values = Array.from({ length: 8 }, (_, i) => `"I’m in"\nعربي 👋 '${version}-${i}'`)
    const results = await Promise.all(
      values.map((value, i) => (i % 2 ? first : second).compareAndSwap(key, version, value)),
    )
    assert.equal(results.filter(Boolean).length, 1)
    saved = { version: version + 1, data: values[results.indexOf(true)] }
    assert.deepEqual(await second.read(key), saved)
    assert.equal(await first.compareAndSwap(key, version, 'stale'), false)
    assert.deepEqual(await first.read(key), saved)
  }
  return saved
}

test('SQLite serializes conditional writes across connections and survives reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'matrix-storage-'))
  const path = join(dir, 'state.sqlite')
  const first = new DatabaseSync(path)
  const second = new DatabaseSync(path)
  try {
    const saved = await exercise(createSQLiteStorage(first), createSQLiteStorage(second), 'server')
    first.close()
    second.close()
    first.open()
    assert.deepEqual(await createSQLiteStorage(first).read('server'), saved)
  } finally {
    if (first.isOpen) first.close()
    if (second.isOpen) second.close()
    await rm(dir, { recursive: true, force: true })
  }
})

function abort(table) {
  const message = `Record has changed since last read in table '${table}'; try restarting transaction [SQL with private text]`
  return Object.assign(new Error(message), { code: 1 })
}

test('ChimeraDB clock abort retries the same guard and recognizes a row conflict', async () => {
  const guards = []
  const store = createDocumentStorage({
    collectionName: 'custom_table',
    async updateOne(filter) {
      guards.push(filter)
      throw abort(guards.length === 1 ? 'oplog_clock' : 'custom_table')
    },
  })
  assert.equal(await store.compareAndSwap('one', 4, 'message'), false)
  assert.deepEqual(guards, [
    { _id: 'one', version: 4 },
    { _id: 'one', version: 4 },
  ])
})

test('a sustained ChimeraDB clock conflict retries the same conditional insert', async () => {
  const attempts = []
  const store = createDocumentStorage({
    collectionName: 'state',
    async insertOne(row) {
      attempts.push(row)
      if (attempts.length <= 5) throw abort('oplog_clock')
      return { acknowledged: true }
    },
  })
  assert.equal(await store.compareAndSwap('session', 0, 'device'), true)
  assert.deepEqual(attempts, Array(6).fill({ _id: 'session', version: 1, data: 'device' }))
})

test('document failures omit SQL, bound clock retries and never retry an uncertain write', async () => {
  let attempts = 0
  const store = createDocumentStorage({
    collectionName: 'state',
    async findOne() {
      throw abort('other')
    },
    async insertOne() {
      attempts++
      throw abort('oplog_clock')
    },
    async updateOne() {
      attempts++
      throw abort('other')
    },
  })
  await assert.rejects(store.read('one'), { message: 'Matrix storage read failed' })
  await assert.rejects(store.compareAndSwap('one', 0, 'x'), {
    message: 'Matrix storage write failed',
  })
  assert.equal(attempts, 9)
  await assert.rejects(store.compareAndSwap('one', 1, 'x'), {
    message: 'Matrix storage write failed',
  })
  assert.equal(attempts, 10)
})

for (const [name, variable] of [
  ['MongoDB', 'MATRIX_MONGO_URI'],
  ['MIE ChimeraDB', 'MATRIX_CHIMERA_URI'],
]) {
  const uri = process.env[variable]
  test(
    `${name} persists one winner per version across clients`,
    { skip: !uri && `Set ${variable} to run` },
    async () => {
      const { MongoClient } = await import('mongodb')
      const key = 'test-' + randomUUID()
      const a = new MongoClient(uri)
      const b = new MongoClient(uri)
      const rows = a.db().collection('matrix_storage_test')
      const store = createDocumentStorage(rows)
      try {
        const other = createDocumentStorage(b.db().collection('matrix_storage_test'))
        const saved = await exercise(store, other, key)
        await b.close()
        assert.deepEqual(await rows.findOne({ _id: key }), { _id: key, ...saved })
      } finally {
        try {
          await rows.deleteOne({ _id: key })
        } finally {
          await Promise.all([a.close(), b.close()])
        }
      }
    },
  )
}
