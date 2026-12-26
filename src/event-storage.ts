import { createHash } from 'node:crypto'
import { MatrixError } from './errors.js'
import type { Graph } from './federation/room-graph.js'
import type { Room, RoomEvent } from './model.js'
import type { State } from './room-store.js'
import { roomState } from './rooms.js'
import { assertServerName } from './server-name.js'
import type { Storage } from './storage.js'

// Row versions fence a delayed helper even when many later commits have
// completed. A reference binds an index entry to the exact bytes it names.
type Ref = { id: string; version: number; hash: string }
type EventRow = {
  event?: RoomEvent
  position?: number
  link?: Graph['links'][string]
  pdu?: NonNullable<Graph['pdus']>[string]
  softFailed?: true
  transactions?: string[]
}
type Index = {
  id: string
  creator: string
  events: Ref[]
  current: string[]
  graph?: Omit<Graph, 'links' | 'pdus' | 'softFailed'>
}
type Change = { kind: 'event' | 'room-index'; ref: Ref; value: EventRow | Index }
const format = 'matrix.events/1'
type Head = Omit<State, 'rooms' | 'transactions'> & {
  format: typeof format
  position: number
  rooms: Ref[]
  pending?: Change[]
}
type Raw = { version: number; data: string }
const hash = (s: string) => createHash('sha256').update(s).digest('base64url')
const conflict = () => new MatrixError(503, 'M_UNKNOWN', 'Concurrent room writes, retry later')
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Incomplete or inconsistent Matrix event store')
}

function bounded(value: string, mib: number) {
  if (Buffer.byteLength(value) > mib * 1024 * 1024)
    throw new MatrixError(507, 'M_RESOURCE_LIMIT_EXCEEDED', 'Matrix transaction too large')
  return value
}

function refs(list: Ref[]) {
  const byId = new Map(list.map((ref) => [ref.id, ref]))
  check(byId.size === list.length)
  return byId
}

// A bounded number of outstanding reads keeps a large recovery
// from exhausting the application's database connection pool.
async function batches<T, R>(items: T[], run: (item: T) => Promise<R>) {
  const result: R[] = []
  for (let i = 0; i < items.length; i += 4)
    result.push(...(await Promise.all(items.slice(i, i + 4).map(run))))
  return result
}

export interface EventStorage extends Storage {
  readonly serverName: string
  /** Finish interrupted writes and validate all referenced records on a cold read. */
  recover(): Promise<{
    format: 'empty' | 'legacy' | 'events'
    position: number
    rooms: number
    events: number
  }>
  /** Explicit, offline conversion. Legacy writers must be stopped before calling. */
  migrate(): Promise<boolean>
  /** Host-only read. The client path still checks membership and host policy. */
  readRoom(roomId: string): Promise<Room | undefined>
}

// Private fast path for roomStore. Keep Storage's string API for hosts
// inspecting the logical record and for legacy integrations.
const adapters = new WeakMap<
  Storage,
  {
    serverName: string
    read: (only?: string) => Promise<{ version: number; data: State }>
    pending: () => Promise<Graph['pending']>
    commit: (data: State, expected: number, only?: string) => Promise<boolean>
  }
>()
export function eventAccess(storage: Storage) {
  return adapters.get(storage)
}

/** One adapter per server and storage namespace. All other host keys pass through. */
export function createEventStorage(base: Storage, serverName: string): EventStorage {
  assertServerName(serverName)
  check(!adapters.has(base))
  const key = serverName + '/rooms'
  const rowKey = (kind: Change['kind'], id: string) => serverName + '/' + kind + '/' + hash(id)
  // Only cache immutable bytes under a verified digest. Each request reads
  // the durable head, even if the previous request ran on this same process.
  const cache = new Map<string, string>()
  let bytes = 0
  function remember(ref: Ref, text: string) {
    if (cache.has(ref.hash)) return
    bytes += Buffer.byteLength(text)
    cache.set(ref.hash, text)
    while (bytes > 4 * 1024 * 1024 || cache.size > 4096) {
      const oldest = cache.keys().next().value!
      bytes -= Buffer.byteLength(cache.get(oldest)!)
      cache.delete(oldest)
    }
  }
  async function load<T>(kind: Change['kind'], ref: Ref, cold = false): Promise<T> {
    const cached = !cold && cache.get(ref.hash)
    if (cached) return JSON.parse(cached)
    const row = await base.read(rowKey(kind, ref.id))
    check(row && row.version === ref.version && hash(row.data) === ref.hash)
    remember(ref, row.data)
    return JSON.parse(row.data)
  }

  // A definite abort can leave the version unchanged (for example, when
  // another ChimeraDB worker touched the same table). Only retry that case.
  // An exception is ambiguous and propagates to the caller.
  async function install(address: string, expected: number, text: string) {
    for (let attempt = 0; attempt < 8; attempt++) {
      if (await base.compareAndSwap(address, expected, text)) return
      const current = await base.read(address)
      if ((current?.version ?? 0) === expected) continue
      check(current && current.version > expected)
      return current
    }
    throw conflict()
  }

  // The first successful head CAS is the commit decision. Any reader can
  // complete the same writes. No process-local lock or clock is authoritative.
  async function materialize(version: number, head: Head) {
    const { pending, ...clean } = head
    check(Array.isArray(pending))
    // One ordered writer per helper avoids racing our own database journal.
    for (const { kind, ref, value } of pending) {
      check(kind === 'event' || kind === 'room-index')
      const text = JSON.stringify(value)
      check(ref.version >= 1 && Number.isSafeInteger(ref.version) && hash(text) === ref.hash)
      const row = await install(rowKey(kind, ref.id), ref.version - 1, text)
      if (row && row.version > ref.version) {
        // A faster helper has already finalized and a later writer won.
        const latest = await base.read(key)
        check(latest && latest.version > version)
        return
      }
      check(!row || row.data === text)
      remember(ref, text)
    }
    await install(key, version, JSON.stringify(clean))
  }

  // Avoid duplicate work among simultaneous requests to this adapter.
  // Other processes can still help immediately, even during a stalled write.
  const helpers = new Map<number, Promise<void>>()
  function finish(version: number, head: Head) {
    const running = helpers.get(version)
    if (running) return running
    const task = materialize(version, head).finally(() => helpers.delete(version))
    helpers.set(version, task)
    return task
  }

  // A reader may race a journal that replaces a redacted event in place.
  // Restart only on a genuinely newer head. A missing row at a stable head
  // is a failed restore, never an empty timeline or an automatic reset.
  async function consistent<T>(read: (row?: Raw, head?: Head) => Promise<T>): Promise<T> {
    for (let i = 0; i < 24; i++) {
      const raw = await base.read(key)
      if (!raw) return read()
      const head = JSON.parse(raw.data)
      if (head.format === undefined) {
        check(Array.isArray(head.rooms) && head.positions && head.transactions)
        return read(raw)
      }
      check(head.format === format && Number.isSafeInteger(head.position) && head.position > 0)
      if (head.pending !== undefined) {
        await finish(raw.version, head)
        continue
      }
      try {
        return await read(raw, head)
      } catch (error) {
        if ((await base.read(key))?.version === raw.version) throw error
      }
    }
    throw conflict()
  }

  async function hydrate(ref: Ref, state: State, cold: boolean) {
    const index = await load<Index>('room-index', ref, cold)
    check(index.id === ref.id)
    const room: Room = { id: ref.id, creator: index.creator, events: [] }
    const graph = index.graph
    if (graph) room.graph = { ...graph, links: {} }
    const records = await batches(index.events, (entry) => load<EventRow>('event', entry, cold))
    for (const [i, row] of records.entries()) {
      const id = index.events[i].id
      if (row.event) {
        check(row.event.event_id === id && row.event.room_id === ref.id)
        room.events.push(row.event)
        check(row.position && row.position > 0)
        state.positions[id] = row.position
      } else check(row.softFailed && row.pdu)
      if (room.graph) {
        check(row.link)
        room.graph.links[id] = row.link
        if (row.pdu) (room.graph.pdus ??= {})[id] = row.pdu
        if (row.softFailed) (room.graph.softFailed ??= {})[id] = true
      }
      for (const txn of row.transactions ?? []) state.transactions[txn] = id
    }
    check(JSON.stringify(roomState(room).map((e) => e.event_id)) === JSON.stringify(index.current))
    return room
  }

  async function project(head: Head, id?: string, cold = false) {
    const { format: _, position, rooms, pending, ...other } = head
    const data: State = { ...other, transactions: {}, rooms: [] }
    for (const ref of rooms)
      if (id === undefined || ref.id === id) data.rooms.push(await hydrate(ref, data, cold))
    return data
  }

  async function prepare(state: State, position: number, previous?: Head, only?: string) {
    const { rooms, transactions, positions, ...other } = state
    const pending: Change[] = []
    const head: Head = {
      ...other,
      format,
      position,
      rooms: [],
      positions: { ...positions },
      pending,
    }
    const before = refs(previous?.rooms ?? [])
    if (only !== undefined) check(rooms.length === 1 && rooms[0].id === only && before.has(only))
    const txns = new Map<string, string[]>()
    for (const [txn, id] of Object.entries(transactions)) {
      const list = txns.get(id) ?? []
      list.push(txn)
      txns.set(id, list)
    }
    function change(kind: Change['kind'], id: string, value: Change['value'], old?: Ref) {
      const digest = hash(JSON.stringify(value))
      if (old?.hash === digest) return old
      const ref = { id, version: (old?.version ?? 0) + 1, hash: digest }
      pending.push({ kind, ref, value })
      return ref
    }
    const seen = new Set<string>()
    for (const room of rooms) {
      const { id, creator, graph } = room
      const prior = before.get(id)
      const old = prior ? await load<Index>('room-index', prior) : undefined
      const priorEvents = refs(old?.events ?? [])
      const index: Index = {
        id,
        creator,
        events: [],
        current: roomState(room).map((e) => e.event_id),
      }
      if (graph) {
        const { links, pdus, softFailed, ...meta } = graph
        index.graph = meta
      }
      const events = new Map(room.events.map((event) => [event.event_id, event]))
      check(events.size === room.events.length)
      const ids = new Set([...events.keys(), ...Object.keys(graph?.links ?? {})])
      for (const eventId of ids) {
        check(!seen.has(eventId))
        seen.add(eventId)
        const event = events.get(eventId)
        const record: EventRow = {
          event,
          position: positions[eventId],
          link: graph?.links[eventId],
          pdu: graph?.pdus?.[eventId],
          softFailed: graph?.softFailed?.[eventId],
          transactions: txns.get(eventId),
        }
        check(!event || (event.room_id === id && record.position && record.position <= position))
        check(!graph || record.link)
        check(event || (record.softFailed && record.pdu))
        txns.delete(eventId)
        delete head.positions[eventId]
        index.events.push(change('event', eventId, record, priorEvents.get(eventId)))
        priorEvents.delete(eventId)
      }
      check(!priorEvents.size)
      head.rooms.push(change('room-index', id, index, prior))
      before.delete(id)
    }
    if (only !== undefined && previous) {
      const updated = head.rooms[0]
      head.rooms = previous.rooms.map((ref) => (ref.id === only ? updated : ref))
    } else check(!before.size)
    check(!txns.size)
    refs(head.rooms)
    return head
  }

  async function publish(raw: Raw | undefined, next: Head) {
    const version = raw?.version ?? 0
    if (!(await base.compareAndSwap(key, version, bounded(JSON.stringify(next), 12)))) return false
    await finish(version + 1, next)
    return true
  }

  async function read(only?: string) {
    return consistent(async (raw, head) => {
      const data: State = head
        ? await project(head, only)
        : raw
          ? JSON.parse(raw.data)
          : { rooms: [], transactions: {}, positions: {} }
      return { version: head?.position ?? raw?.version ?? 0, data }
    })
  }

  async function commit(data: State, expected: number, only?: string) {
    // Retry a raced read, never a write with an unknown outcome.
    const plan = await consistent(async (raw, head) => {
      if ((head?.position ?? raw?.version ?? 0) !== expected) return
      if (raw && !head)
        return () => base.compareAndSwap(key, expected, bounded(JSON.stringify(data), 8))
      const next = await prepare(data, expected + 1, head, only)
      return () => publish(raw, next)
    })
    return plan ? plan() : false
  }

  const storage: EventStorage = {
    serverName,
    async read(address) {
      if (address !== key) return base.read(address)
      const { version, data } = await read()
      return version ? { version, data: JSON.stringify(data) } : undefined
    },
    async compareAndSwap(address, expected, data) {
      if (address !== key) return base.compareAndSwap(address, expected, data)
      return commit(JSON.parse(data), expected)
    },
    async readRoom(id) {
      return (await read(id)).data.rooms.find((room) => room.id === id)
    },
    async recover() {
      return consistent(async (raw, head) => {
        const data: State | undefined = head
          ? await project(head, undefined, true)
          : raw && JSON.parse(raw.data)
        return {
          format: head ? 'events' : raw ? 'legacy' : 'empty',
          position: head?.position ?? raw?.version ?? 0,
          rooms: data?.rooms.length ?? 0,
          events: data?.rooms.reduce((n, room) => n + room.events.length, 0) ?? 0,
        }
      })
    },
    async migrate() {
      const plan = await consistent(async (raw, head) => {
        if (!raw || head) return
        const next = await prepare(JSON.parse(raw.data), raw.version)
        return () => publish(raw, next)
      })
      return plan ? plan() : false
    },
  }
  // On restart, check delivery queues without loading entire timelines.
  // A pending journal still has to finish before indexes can be trusted.
  async function pending() {
    return consistent(async (raw, head) => {
      if (!head) {
        const legacy: State | undefined = raw && JSON.parse(raw.data)
        return legacy?.rooms.flatMap((room) => room.graph?.pending ?? []) ?? []
      }
      const queues = await batches(head.rooms, async (ref) => {
        const index = await load<Index>('room-index', ref)
        check(index.id === ref.id)
        return index.graph?.pending ?? []
      })
      return queues.flat()
    })
  }
  adapters.set(storage, { serverName, read, commit, pending })
  return storage
}
