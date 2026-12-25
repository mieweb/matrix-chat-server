import type { DatabaseSync } from 'node:sqlite'
import type { Storage } from './storage.js'

/** The host owns the database connection and its lifetime. */
export function createSQLiteStorage(db: DatabaseSync): Storage {
  db.exec(`CREATE TABLE IF NOT EXISTS matrix_state (
    id TEXT PRIMARY KEY, version INTEGER NOT NULL, data TEXT NOT NULL
  ) STRICT`)
  const select = db.prepare('SELECT version, data FROM matrix_state WHERE id = ?')
  const insert = db.prepare(
    'INSERT INTO matrix_state (id, version, data) VALUES (?, 1, ?) ON CONFLICT (id) DO NOTHING',
  )
  const update = db.prepare(
    'UPDATE matrix_state SET version = version + 1, data = ? WHERE id = ? AND version = ?',
  )

  return {
    async read(key) {
      const row = select.get(key)
      if (!row) return undefined
      if (typeof row.version !== 'number' || typeof row.data !== 'string') {
        throw new Error('Invalid Matrix storage record')
      }
      return { version: row.version, data: row.data }
    },

    async compareAndSwap(key, expectedVersion, data) {
      // Each path is a single conditional statement, including first creation.
      const result =
        expectedVersion === 0 ? insert.run(key, data) : update.run(data, key, expectedVersion)
      return result.changes === 1
    },
  }
}
