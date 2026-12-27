import { setTimeout as delay } from 'node:timers/promises'
import type { Storage } from './storage.js'

/** Use this shape for a dedicated MongoDB or ChimeraDB collection. */
export interface StorageDocument {
  _id: string
  version: number
  data: string
}

/** Structural so hosts can use their own Mongo driver without a runtime dependency. */
export interface DocumentCollection {
  readonly collectionName: string
  findOne(filter: { _id: string }): Promise<StorageDocument | null>
  insertOne(row: StorageDocument): Promise<{ acknowledged: boolean }>
  updateOne(
    filter: { _id: string; version: number },
    update: { $set: { version: number; data: string } },
  ): Promise<{ acknowledged: boolean; matchedCount: number }>
}

function abortedTable(error: Error & { code: unknown }) {
  if (error.code !== 1) return undefined
  return /^Record has changed since last read in table '([^']+)'; try restarting transaction(?: |$)/.exec(
    error.message,
  )?.[1]
}

export function createDocumentStorage(collection: DocumentCollection): Storage {
  return {
    async read(key) {
      try {
        const row = await collection.findOne({ _id: key })
        if (!row) return undefined
        if (Number.isSafeInteger(row.version) && row.version > 0 && typeof row.data === 'string') {
          return { version: row.version, data: row.data }
        }
      } catch {
        // A server error can include SQL and the entire state document.
      }
      throw new Error('Matrix storage read failed')
    },

    async compareAndSwap(key, expectedVersion, data) {
      const next = { version: expectedVersion + 1, data }
      for (let attempt = 0; ; attempt++) {
        try {
          if (expectedVersion === 0) {
            const result = await collection.insertOne({ _id: key, ...next })
            if (result.acknowledged) return true
          } else {
            const result = await collection.updateOne(
              { _id: key, version: expectedVersion },
              { $set: next },
            )
            if (result.acknowledged) return result.matchedCount === 1
          }
        } catch (error) {
          if (error instanceof Error && 'code' in error) {
            if (expectedVersion === 0 && error.code === 11000) return false
            const table = abortedTable(error)
            if (table && table !== 'oplog_clock' && table === collection.collectionName)
              return false
            // An unrelated write can contend on ChimeraDB's internal clock.
            // Retry only that explicit abort, with the original version guard.
            if (table === 'oplog_clock' && attempt < 8) {
              // Stagger independent workers competing for the same database clock.
              const wait = 2 ** attempt
              await delay(wait + Math.floor(Math.random() * wait))
              continue
            }
          }
        }
        throw new Error('Matrix storage write failed')
      }
    },
  }
}
