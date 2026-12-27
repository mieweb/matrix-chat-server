import type { Pdu } from './pdu.js'
import { createHash, randomUUID } from 'node:crypto'
import { MatrixError } from '../errors.js'
import type { Storage } from '../storage.js'

interface Transaction {
  id: string
  destination: string
  body: Record<string, unknown>
  lease?: { owner: string; expires: number }
}

interface Queue {
  pending: Transaction[]
  seen: string[]
}

// Device transaction IDs have length 32. Reserve length 31 for PDUs.
export const roomTransactionId = (destination: string, eventId: string) =>
  createHash('sha256')
    .update(JSON.stringify([destination, eventId]))
    .digest('base64url')
    .slice(0, 31)

const queueKey = (origin: string) => origin + '/federation/outbox'

export async function queuedIds(storage: Storage, origin: string) {
  const row = await storage.read(queueKey(origin))
  const queue: Queue = row ? JSON.parse(row.data) : { pending: [], seen: [] }
  return new Set(queue.pending.map((item) => item.id))
}

// Per destination, Matrix requires a 200 for the head transaction before
// starting the next ID. The host calls flush and schedules retries. A worker
// crash can repeat a send, so receivers must deduplicate the stable ID.
export function outbox(
  storage: Storage,
  origin: string,
  destination: string,
  send: (txnId: string, body: Record<string, unknown>) => Promise<void>,
) {
  // A device retry is scoped to the origin, even if its payload names a
  // different destination. Keep deduplication and queue insertion atomic.
  const key = queueKey(origin)
  const forPeer = (txn: Transaction) => txn.destination === destination

  async function update<T>(edit: (queue: Queue) => T | undefined) {
    for (let attempt = 0; attempt < 32; attempt++) {
      const row = await storage.read(key)
      const queue: Queue = row ? JSON.parse(row.data) : { pending: [], seen: [] }
      const result = edit(queue)
      if (result === undefined) return
      if (await storage.compareAndSwap(key, row?.version ?? 0, JSON.stringify(queue))) return result
    }
    throw new MatrixError(503, 'M_UNKNOWN', 'Concurrent federation writes, retry later')
  }

  async function append(id: string, pdus: Pdu[], edus: Record<string, unknown>[]) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id))
      throw new MatrixError(400, 'M_INVALID_PARAM', 'Invalid federation transaction ID')
    const body = JSON.stringify({ origin, origin_server_ts: Date.now(), pdus, edus })
    if (Buffer.byteLength(body) > 65536)
      throw new MatrixError(413, 'M_TOO_LARGE', 'Federation transaction exceeds 64 KiB')
    await update((queue) => {
      if (queue.seen.includes(id)) return
      // Below 8 MiB even with maximum-sized messages. Never discard an old
      // ID to make room for a new one in this bounded pilot.
      if (queue.pending.length >= 100 || queue.seen.length >= 1024)
        throw new MatrixError(507, 'M_RESOURCE_LIMIT_EXCEEDED', 'Federation outbox is full')
      queue.seen.push(id)
      queue.pending.push({ id, destination, body: JSON.parse(body) })
      return true
    })
  }

  async function flush(limit = 50) {
    let sent = 0
    while (sent < limit) {
      const owner = randomUUID()
      const next = await update(({ pending }) => {
        const head = pending.find(forPeer)
        if (!head || (head.lease && head.lease.expires > Date.now())) return
        head.lease = { owner, expires: Date.now() + 30000 }
        return head
      })
      if (!next) break
      let delivered = false
      let committed
      try {
        await send(next.id, next.body)
        delivered = true
      } finally {
        committed = await update(({ pending }) => {
          const index = pending.findIndex(forPeer)
          const head = pending[index]
          if (head?.lease?.owner !== owner) return
          if (delivered) pending.splice(index, 1)
          else delete head.lease
          return true
        })
      }
      if (!committed) break
      sent++
    }
    return sent
  }

  return {
    enqueue: (id: string, edu: Record<string, unknown>) => append(id, [], [edu]),
    enqueueRoom: (eventId: string, pdu: Pdu) =>
      append(roomTransactionId(destination, eventId), [pdu], []),
    flush,
  }
}
