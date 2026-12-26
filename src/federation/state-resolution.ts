import type { Room, RoomEvent } from '../model.js'
import { allowedMembership } from './member-events.js'
import { clientEvent } from './pdu.js'
import { requireRoom } from './room-graph.js'

type State = Map<string, RoomEvent>
const key = (event: RoomEvent) => JSON.stringify([event.type, event.state_key])
const order = (a: RoomEvent, b: RoomEvent) =>
  a.origin_server_ts - b.origin_server_ts ||
  (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0)

// Matrix v11 state resolution for the supported room model. The creator is
// always level 100 and everyone else level 0. Power levels and join rules
// cannot change, so every mutable event shares a single power mainline.
function merge(room: Room, states: State[], events: Map<string, RoomEvent>): State {
  if (!states.length) return new Map()
  if (states.every((s) => s === states[0])) return states[0]
  const { links } = room.graph!
  const common: State = new Map()
  const conflicts = new Set<string>()
  for (const state of states) {
    for (const [k, event] of state) {
      if (states.every((s) => s.get(k)?.event_id === event.event_id)) common.set(k, event)
      else conflicts.add(event.event_id)
    }
  }

  function chain(ids: string[]) {
    const auth = new Set<string>()
    while (ids.length) {
      const link = links[ids.pop()!]
      requireRoom(link)
      for (const id of link.auth) {
        if (auth.has(id)) continue
        auth.add(id)
        ids.push(id)
      }
    }
    return auth
  }
  // Include superseded auth events present in only some branches. Looking
  // only at each branch's latest membership can resurrect an old invitation.
  const chains = states.map((s) => chain([...s.values()].map((e) => e.event_id)))
  for (const ids of chains)
    for (const id of ids) if (!chains.every((s) => s.has(id))) conflicts.add(id)

  const pending = new Set<RoomEvent>()
  const power = new Set<string>()
  for (const id of conflicts) {
    const event = events.get(id)
    requireRoom(event?.type === 'm.room.member')
    pending.add(event)
    if (event.content.membership === 'leave' && event.sender !== event.state_key) power.add(id)
  }
  for (const id of chain([...power])) if (conflicts.has(id)) power.add(id)

  const result = new Map(common)
  function authorize(event: RoomEvent) {
    // If a required key is absent, fall back to the event's verified auth
    // references. Never let an old reference replace a resolved value.
    const state = new Map(result)
    for (const id of links[event.event_id].auth) {
      const ref = events.get(id)
      requireRoom(ref)
      if (!state.has(key(ref))) state.set(key(ref), ref)
    }
    if (allowedMembership({ ...room, graph: undefined, events: [...state.values()] }, event))
      result.set(key(event), event)
  }

  const level = (event: RoomEvent) => (event.sender === room.creator ? 100 : 0)
  // Reverse topological power order. Re-evaluate eligibility after every
  // selection because it can unblock a higher-priority event.
  while (power.size) {
    const next = [...power]
      .filter((id) => links[id].auth.every((ref) => !power.has(ref)))
      .map((id) => events.get(id)!)
      .sort((a, b) => level(b) - level(a) || order(a, b))[0]
    requireRoom(next)
    authorize(next)
    power.delete(next.event_id)
    pending.delete(next)
  }
  for (const event of [...pending].sort(order)) authorize(event)
  for (const [k, event] of common) result.set(k, event)
  return result
}

// Resolve the *whole set* of predecessor states together. Pairwise merging
// is not associative. Evaluate ancestors once and avoid recursion on long
// timelines. Never reorder the local append-only stream or its sync cursors.
export function resolvedState(room: Room, heads = room.graph!.heads): RoomEvent[] {
  const graph = room.graph!
  const events = new Map(room.events.map((event) => [event.event_id, event]))
  const reached = new Set(heads)
  for (const id of reached) {
    const link = graph.links[id]
    requireRoom(link)
    for (const prev of link.prev) reached.add(prev)
  }
  const after = new Map<string, State>()
  function at(ids: string[]) {
    return merge(
      room,
      ids.map((id) => {
        const state = after.get(id)
        requireRoom(state)
        return state
      }),
      events,
    )
  }
  const sorted = [...reached].sort((a, b) => graph.links[a].depth - graph.links[b].depth)
  for (const id of sorted) {
    let event = events.get(id)
    if (!event) {
      // A soft-failed state change can still be referenced by an authorized
      // descendant. The PDU is kept separately from the visible timeline.
      const pdu = graph.pdus?.[id]
      requireRoom(pdu)
      event = clientEvent(pdu)
      events.set(id, event)
    }
    const state = at(graph.links[id].prev)
    after.set(id, event.state_key === undefined ? state : new Map(state).set(key(event), event))
  }
  return [...at(heads).values()]
}

export function beforeEvent(room: Room, prev: string[]): Room {
  const graph = room.graph
  if (!graph?.dynamic) return room
  // No branch can bypass the room policy established at bootstrap.
  requireRoom(
    prev.length && prev.every((id) => graph.links[id]?.depth >= graph.links[graph.base].depth),
  )
  return { ...room, graph: undefined, events: resolvedState(room, prev) }
}
