import { randomUUID } from 'node:crypto'
import { affectedAuthors } from './revisions.js'
import { membership } from './rooms.js'
import type { RoomEvent } from './model.js'
import type { Options } from './index.js'
import type { State } from './room-store.js'

export interface ReviewNotice {
  roomId: string
  editId: string
  recipient: string
  deliveryId: string
}
export interface PushHook {
  subscribed(userId: string, roomId: string): boolean | Promise<boolean>
  /** Deduplicate by deliveryId, even when a previous acknowledgement was lost. */
  deliver(notice: ReviewNotice): Promise<void>
}
export interface NoticeRow extends ReviewNotice {
  pending: boolean
  lease?: { owner: string; expires: number }
}
// Pending review notices belong to the account’s original grant. A later
// invitation must not reactivate them, even if no worker ran while offline.
export function retireNotices(data: State, leave: Pick<RoomEvent, 'room_id' | 'state_key'>) {
  if (data.notices)
    data.notices = data.notices.filter(
      (notice) => notice.roomId !== leave.room_id || notice.recipient !== leave.state_key,
    )
}

export async function recordNotices(
  data: State,
  event: RoomEvent,
  serverName: string,
  push?: PushHook,
) {
  if (event.type !== 'm.room.message' || !event.content['m.new_content']) return
  const room = data.rooms.find((r) => r.id === event.room_id)!
  for (const recipient of affectedAuthors(room.id, room.events, event.event_id)) {
    if (
      recipient.slice(recipient.indexOf(':') + 1) !== serverName ||
      membership(room, recipient) !== 'join'
    )
      continue
    const pending = (await push?.subscribed(recipient, room.id)) ?? false
    ;(data.notices ??= []).push({
      recipient,
      roomId: room.id,
      editId: event.event_id,
      deliveryId: randomUUID(),
      pending,
    })
  }
}

// One bounded drain per host call. A failed attempt remains durable, and a
// concurrent worker can only claim it after its lease expires.
export function delivery<S>(
  options: Options<S>,
  read: () => Promise<{ data: State; version: number }>,
  commit: (data: State, version: number) => Promise<boolean>,
  isActive: (id: string) => Promise<boolean>,
) {
  const { push, identity } = options
  return async function deliverPending() {
    if (!push) return 0
    const owner = randomUUID()
    const { data } = await read()
    const pending = (data.notices ?? []).filter((row) => row.pending).slice(0, 50)
    let sent = 0
    for (const { deliveryId } of pending) {
      const { data, version } = await read()
      const row = data.notices?.find((n) => n.deliveryId === deliveryId)
      if (!row?.pending || (row.lease && row.lease.expires > Date.now())) continue
      row.lease = { owner, expires: Date.now() + 30_000 }
      if (!(await commit(data, version))) continue
      const { roomId, editId, recipient } = row
      const room = data.rooms.find((r) => r.id === roomId)
      const localId = recipient.slice(1, recipient.indexOf(':'))
      const canRead =
        room &&
        membership(room, recipient) === 'join' &&
        room.events.some(
          (event) => event.event_id === editId && !event.unsigned?.redacted_because,
        ) &&
        (await isActive(localId)) &&
        (!identity.authorize ||
          (await identity.authorize(localId, {
            method: 'GET',
            path: ['rooms', roomId, 'messages'],
          })))
      if (canRead && (await push.subscribed(recipient, roomId))) {
        await push.deliver({ roomId, editId, recipient, deliveryId })
        sent++
      }
      for (let i = 0; i < 8; i++) {
        const latest = await read()
        const ack = latest.data.notices?.find((n) => n.deliveryId === deliveryId)
        if (ack?.lease?.owner !== owner) break
        ack.pending = false
        delete ack.lease
        if (await commit(latest.data, latest.version)) break
      }
    }
    return sent
  }
}
