import type { Room, RoomEvent } from '../model.js'
import { membership, roomState } from '../rooms.js'
import { userParts } from './devices.js'
import { clientEvent, type Pdu } from './pdu.js'
import { checkLinks, link, requireRoom } from './room-graph.js'

export const member = 'm.room.member'
export type MemberEvent = Pick<RoomEvent, 'sender' | 'state_key' | 'type' | 'content'>

// Dynamic rooms have immutable power levels and invite-only join rules.
// The creator is the only user above the invite and kick thresholds.
export function allowedMembership(room: Room, event: MemberEvent) {
  const { sender, state_key: target, content } = event
  if (
    event.type !== member ||
    !target ||
    'third_party_invite' in content ||
    'join_authorised_via_users_server' in content
  )
    return false
  const status = membership(room, target)
  const owner = sender === room.creator && membership(room, sender) === 'join'
  switch (content.membership) {
    case 'invite':
      return owner && sender !== target && status !== 'join' && status !== 'ban'
    case 'join':
      return sender === target && (status === 'invite' || status === 'join')
    case 'leave':
      return sender === target ? status === 'invite' || status === 'join' : owner
    default:
      return false
  }
}

export function hasResident(room: Room, server: string) {
  return roomState(room).some(
    (e) =>
      e.type === member &&
      e.content.membership === 'join' &&
      userParts(e.state_key).server === server,
  )
}

export function refreshDestinations(room: Room, server: string) {
  const hosts = new Set(
    roomState(room)
      .filter((e) => e.type === member && e.content.membership === 'join')
      .map((e) => userParts(e.state_key).server),
  )
  hosts.delete(server)
  room.graph!.destinations = [...hosts]
}

// Authorization from a prior membership cannot cross a removal and rejoin.
export function usesCurrentMembership(room: Room, pdu: Pdu) {
  return roomState(room).some(
    (e) => e.type === member && e.state_key === pdu.sender && pdu.auth_events.includes(e.event_id),
  )
}

export function applyMembership(room: Room, pdu: Pdu, server: string, incoming = false) {
  requireRoom(room.graph?.dynamic)
  const before = checkLinks(room, pdu)
  requireRoom(allowedMembership(before, pdu))
  // A signed reply to an earlier invitation cannot decide a newer one.
  // A delayed self-leave also cannot cancel a subsequent rejoin.
  const sameMembership = pdu.sender !== pdu.state_key || usesCurrentMembership(room, pdu)
  const soft = !sameMembership || !allowedMembership(room, pdu)
  requireRoom(!soft || incoming)
  const host = userParts(pdu.state_key).server
  if (pdu.content.membership === 'invite') requireRoom(pdu.signatures[host])
  const event = clientEvent(pdu)
  link(room, pdu, event.event_id, soft)
  if (soft) return
  room.events.push(event)
  refreshDestinations(room, server)
}
