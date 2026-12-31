import { eventAccess } from './event-storage.js'
import { MatrixError } from './errors.js'
import type { RoomData } from './model.js'
import type { NoticeRow } from './notifications.js'
import type { Storage } from './storage.js'

export interface State extends RoomData {
  notices?: NoticeRow[]
  invitations?: import('./federation/membership.js').Invitation[]
  /** Withdrawn grants needed while a co-resident is still installing the first room graph. */
  bootstrapWithdrawals?: Record<string, Record<string, import('./federation/pdu.js').Pdu>>
  roomReceipts?: Record<string, string>
  positions: Record<string, number>
}

// Every ingress path uses the same compare-and-swap boundary. A room event,
// sync offset, pending fan-out and private notices become visible together.
export function roomStore(serverName: string, storage: Storage) {
  const events = eventAccess(storage)
  if (events && events.serverName !== serverName) throw Error('Wrong event storage namespace')
  const key = serverName + '/rooms'
  async function read(only?: string) {
    if (events) return events.read(only)
    const row = await storage.read(key)
    const data: State = row ? JSON.parse(row.data) : { rooms: [], transactions: {}, positions: {} }
    if ('format' in data) throw Error('Matrix event store requires createEventStorage')
    return { data, version: row?.version ?? 0 }
  }
  async function commit(data: State, version: number, only?: string) {
    if (events) return events.commit(data, version, only)
    const text = JSON.stringify(data)
    if (Buffer.byteLength(text) > 8 * 1024 * 1024)
      throw new MatrixError(507, 'M_RESOURCE_LIMIT_EXCEEDED', 'Pilot room store is full')
    return storage.compareAndSwap(key, version, text)
  }
  async function update(edit: (data: State, position: number) => Promise<boolean>) {
    for (let i = 0; i < 12; i++) {
      const { data, version } = await read()
      if (!(await edit(data, version + 1)) || (await commit(data, version))) return
    }
    throw new MatrixError(503, 'M_UNKNOWN', 'Concurrent room writes, retry later')
  }
  async function pending() {
    if (events) return events.pending()
    return (await read()).data.rooms.flatMap((room) => room.graph?.pending ?? [])
  }
  return { key, read, commit, update, pending }
}
