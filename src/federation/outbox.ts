import type { Pdu } from './pdu.js'
import { createHash, randomUUID } from 'node:crypto'
import { MatrixError } from '../errors.js'
import { roomStore } from '../room-store.js'
import type { Storage } from '../storage.js'

export const deliveryBatchSize = 50

interface Transaction {
  id: string
  destination: string
  body: Record<string, unknown>
  lease?: { owner: string; expires: number }
}

interface Queue {
  pending: Transaction[]
  seen: string[]
  /** Transaction ID to signed departure ID. A cancellation is never a remote receipt. */
  cancelledBy?: Record<string, string>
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

function queueUpdate(storage: Storage, origin: string) {
  // A device retry is scoped to the origin, even if its payload names a
  // different destination. Keep deduplication and queue insertion atomic.
  const key = queueKey(origin)

  return async function update<T>(edit: (queue: Queue) => T | undefined) {
    for (let attempt = 0; attempt < 32; attempt++) {
      const row = await storage.read(key)
      const queue: Queue = row ? JSON.parse(row.data) : { pending: [], seen: [] }
      const result = edit(queue)
      if (result === undefined) return
      if (await storage.compareAndSwap(key, row?.version ?? 0, JSON.stringify(queue))) return result
    }
    throw new MatrixError(503, 'M_UNKNOWN', 'Concurrent federation writes, retry later')
  }
}

// The launcher serializes this with flush. A retired introduction can no
// longer receive a transaction, even if another room still uses that peer.
// Repeat both removals after a crash, retaining receipts and deduplication IDs.
export async function retireRoomDeliveries(
  storage: Storage,
  origin: string,
  retired: ReadonlyMap<string, ReadonlySet<string>>,
  revoked: ReadonlySet<string>,
) {
  const store = roomStore(origin, storage)
  const obsolete = (roomId: string, destination: string) =>
    revoked.has(destination) || retired.get(roomId)?.has(destination)
  if ((await store.pending()).some((tx) => obsolete(tx.pdu.room_id, tx.destination))) {
    await store.update(async ({ rooms }) => {
      let changed = false
      for (const { id, graph } of rooms) {
        if (!graph || (!revoked.size && !retired.has(id))) continue
        const before = graph.pending.length
        graph.pending = graph.pending.filter((tx) => !obsolete(id, tx.destination))
        if (before !== graph.pending.length) changed = true
      }
      return changed
    })
  }
  const update = queueUpdate(storage, origin)
  await update((queue) => {
    const before = queue.pending.length
    queue.pending = queue.pending.filter(({ body, destination }) => {
      if (revoked.has(destination)) return false
      const pdus = body.pdus
      return (
        !Array.isArray(pdus) || pdus.length !== 1 || !retired.get(pdus[0].room_id)?.has(destination)
      )
    })
    if (before !== queue.pending.length) return true
  })
}

// For authorized work, require a 200 for the head transaction before
// starting the next ID. The host calls flush and schedules retries. A worker
// crash can repeat a send, so receivers must deduplicate the stable ID.
export function outbox(
  storage: Storage,
  origin: string,
  destination: string,
  send: (txnId: string, body: Record<string, unknown>) => Promise<void | { cancelledBy: string }>,
) {
  const forPeer = (txn: Transaction) => txn.destination === destination
  const update = queueUpdate(storage, origin)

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

  async function drain(limit = deliveryBatchSize) {
    let sent = 0
    let processed = 0
    while (processed < limit) {
      const owner = randomUUID()
      const next = await update(({ pending }) => {
        const head = pending.find(forPeer)
        if (!head || (head.lease && head.lease.expires > Date.now())) return
        head.lease = { owner, expires: Date.now() + 30000 }
        return head
      })
      if (!next) break
      let completed = false
      let cancelledBy: string | undefined
      let committed
      try {
        cancelledBy = (await send(next.id, next.body))?.cancelledBy
        completed = true
      } finally {
        committed = await update((queue) => {
          const { pending } = queue
          const index = pending.findIndex(forPeer)
          const head = pending[index]
          if (head?.lease?.owner !== owner) return
          if (completed) {
            // Retain the deduplication ID and record why this lease ended.
            // A network error or bad receipt always leaves the head in place.
            if (cancelledBy) (queue.cancelledBy ??= {})[head.id] = cancelledBy
            pending.splice(index, 1)
          } else delete head.lease
          return true
        })
      }
      if (!committed) break
      processed++
      if (!cancelledBy) sent++
    }
    return { sent, processed }
  }

  return {
    enqueue: (id: string, edu: Record<string, unknown>) => append(id, [], [edu]),
    enqueueRoom: (eventId: string, pdu: Pdu) =>
      append(roomTransactionId(destination, eventId), [pdu], []),
    drain,
    flush: async (limit?: number) => (await drain(limit)).sent,
  }
}
