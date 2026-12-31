import { randomBytes } from 'node:crypto'
import { MatrixError } from '../errors.js'
import type { Content, Room, RoomEvent } from '../model.js'
import { beforeEvent } from './state-resolution.js'
import { membership } from '../rooms.js'
import { userParts } from './devices.js'
import { clientEvent, countersignPdu, redactedPdu, signPdu, verifyPdu, type Pdu } from './pdu.js'
import type { Signer } from './signing.js'

export interface Graph {
  dynamic?: boolean
  /** Deny access for the exact local invite or join until an authorized backfill installs this kick. */
  withdrawals?: Record<string, Pdu>
  softFailed?: Record<string, true>
  /** Exact signed events retained for authenticated history reads. Older stores have links only. */
  pdus?: Record<string, Pdu>
  base: string
  heads: string[]
  links: Record<string, { depth: number; prev: string[]; auth: string[] }>
  destinations: string[]
  pending: { destination: string; eventId: string; pdu: Pdu }[]
}

export function requireRoom(value: unknown): asserts value {
  if (!value) throw new MatrixError(403, 'M_FORBIDDEN', 'Event outside approved room history')
}

const create = 'm.room.create'
const member = 'm.room.member'
const levels = 'm.room.power_levels'
const rules = 'm.room.join_rules'
const history = 'm.room.history_visibility'
const guest = 'm.room.guest_access'
type Candidate = Pick<RoomEvent, 'sender' | 'type' | 'state_key' | 'content'>
type Pin = { keyId: string; publicKey: string }

function state(room: Room, type: string, key = '') {
  return room.events.findLast((e) => e.type === type && e.state_key === key)
}

// Version 11 auth event selection for invite-only rooms.
function authIds(room: Room, next: Candidate) {
  if (next.type === create) return []
  const refs = [state(room, create), state(room, levels), state(room, member, next.sender)]
  if (next.type === member) {
    refs.push(state(room, member, next.state_key))
    if (next.content.membership !== 'leave') refs.push(state(room, rules))
  }
  return [...new Set(refs.flatMap((e) => (e ? [e.event_id] : [])))]
}

export function link(room: Room, pdu: Pdu, id: string, softFailed = false) {
  const graph = room.graph!
  const pdus = (graph.pdus ??= {})
  pdus[id] = pdu
  graph.links[id] = { depth: pdu.depth, prev: pdu.prev_events, auth: pdu.auth_events }
  if (softFailed) {
    // A valid causal ancestor, but no new head, redaction or client event.
    ;(graph.softFailed ??= {})[id] = true
    return
  }
  if (pdu.type === 'm.room.redaction' && typeof pdu.content.redacts === 'string') {
    const target = pdus[pdu.content.redacts]
    if (target) pdus[pdu.content.redacts] = redactedPdu(target)
  }
  graph.heads = [...graph.heads.filter((head) => !pdu.prev_events.includes(head)), id]
  if (graph.heads.length > 20)
    throw new MatrixError(503, 'M_UNKNOWN', 'Too many concurrent room branches, retry after merge')
}

function depth(room: Room, parents: string[]) {
  return (
    1 +
    Math.max(
      0,
      ...parents.map((id) => {
        const parent = room.graph!.links[id]
        requireRoom(parent)
        return parent.depth
      }),
    )
  )
}

export function template(room: Room, event: Omit<RoomEvent, 'room_id' | 'event_id' | 'unsigned'>) {
  const prev_events = room.graph!.heads
  return {
    ...event,
    room_id: room.id,
    prev_events,
    auth_events: authIds(beforeEvent(room, prev_events), event),
    depth: depth(room, prev_events),
  }
}

export function signNext(
  room: Room,
  event: Omit<RoomEvent, 'room_id' | 'event_id' | 'unsigned'>,
  server: string,
  signer: Signer,
) {
  return signPdu(template(room, event), server, signer)
}

export function checkAuth(before: Room, pdu: Pdu) {
  const auth = authIds(before, pdu)
  requireRoom(
    pdu.room_id === before.id &&
      auth.length === pdu.auth_events.length &&
      auth.every((id) => pdu.auth_events.includes(id)),
  )
}

export function checkLinks(room: Room, pdu: Pdu) {
  const before = beforeEvent(room, pdu.prev_events)
  checkAuth(before, pdu)
  requireRoom(pdu.depth === depth(room, pdu.prev_events))
  return before
}

// Only the causal past of a confirmation can tell us what the author reviewed.
// An edit on a concurrent branch invalidates it during projection, even if the
// edit reached this server before the confirmation.
export function causalHistory(room: Room, pdu: Pdu) {
  const graph = room.graph!
  const before = checkLinks(room, pdu)
  requireRoom(pdu.state_key === undefined && membership(before, pdu.sender) === 'join')
  const seen = new Set<string>()
  const stack = [...pdu.prev_events]
  while (stack.length) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    if (id !== graph.base) {
      const link = graph.links[id]
      requireRoom(link && link.depth > graph.links[graph.base].depth)
      stack.push(...link.prev)
    }
  }
  requireRoom(seen.has(graph.base))
  const result = room.events.filter((e) => e.state_key !== undefined || seen.has(e.event_id))
  // Validate references against what the author could see. Hidden ancestors
  // participate only here, never in the client's revision projection.
  if (graph.softFailed) {
    for (const id of seen) if (graph.softFailed[id]) result.push(clientEvent(graph.pdus![id]))
  }
  return result
}

function checkPower(content: Content, creator: string) {
  const { users, events } = content
  requireRoom(
    users &&
      typeof users === 'object' &&
      !Array.isArray(users) &&
      Object.keys(users).length === 1 &&
      (users as Content)[creator] === 100 &&
      content.users_default === 0 &&
      content.events_default === 0 &&
      content.invite === 50 &&
      content.redact === 50 &&
      content.state_default === 50,
  )
  for (const field of ['ban', 'kick', 'historical']) {
    if (field in content) requireRoom(Number.isSafeInteger(content[field]))
  }
  const notifications = content.notifications
  if (notifications !== undefined)
    requireRoom(
      notifications &&
        typeof notifications === 'object' &&
        !Array.isArray(notifications) &&
        Object.values(notifications).every(Number.isSafeInteger),
    )
  if (events !== undefined) {
    requireRoom(events && typeof events === 'object' && !Array.isArray(events))
    for (const [type, level] of Object.entries(events)) {
      requireRoom(
        type.startsWith('m.room.') &&
          type !== 'm.room.message' &&
          type !== 'm.room.redaction' &&
          Number.isInteger(level) &&
          level >= 50 &&
          level <= 100,
      )
    }
  }
}

function checkState(room: Room, pdu: Pdu) {
  const { sender, state_key: target, content, type } = pdu
  const { creator, events } = room
  requireRoom(typeof target === 'string')
  checkLinks(room, pdu)
  requireRoom(
    pdu.prev_events.length === room.graph!.heads.length &&
      pdu.prev_events.every((id) => room.graph!.heads.includes(id)),
  )
  if (!events.length) {
    requireRoom(
      type === create &&
        target === '' &&
        content.room_version === '11' &&
        (content['m.federate'] === undefined || content['m.federate'] === true) &&
        room.id.slice(room.id.indexOf(':') + 1) === userParts(creator).server,
    )
    return
  }
  if (type === member)
    requireRoom(
      !('third_party_invite' in content) && !('join_authorised_via_users_server' in content),
    )
  if (events.length === 1) {
    requireRoom(
      type === member && sender === creator && target === creator && content.membership === 'join',
    )
    return
  }
  if (type === member) {
    requireRoom(state(room, rules) && state(room, levels) && state(room, history))
    const status = membership(room, target)
    if (content.membership === 'invite') requireRoom(!status && sender === creator)
    else requireRoom(status === 'invite' && sender === target && content.membership === 'join')
    return
  }
  requireRoom(sender === creator && target === '' && !state(room, type))
  if (type === levels) {
    requireRoom(events.length === 2)
    checkPower(content, creator)
    return
  }
  requireRoom(state(room, levels))
  requireRoom(
    (type === rules && content.join_rule === 'invite') ||
      (type === history && content.history_visibility === 'shared') ||
      (type === guest && content.guest_access === 'forbidden'),
  )
}

function blank(id: string, creator: string): Room {
  return {
    id,
    creator,
    events: [],
    graph: { base: '', heads: [], links: {}, destinations: [], pending: [] },
  }
}

function addState(room: Room, pdu: Pdu) {
  checkState(room, pdu)
  const event = clientEvent(pdu)
  link(room, pdu, event.event_id)
  room.events.push(event)
  room.graph!.base = event.event_id
}

// Fixed provisioning and dynamic joins share the signed v11 creation policy.
export function roomSetup(
  server: string,
  signer: Signer,
  pin: (origin: string) => Pin,
  active: (id: string) => Promise<boolean>,
) {
  function verify(state: readonly Pdu[]) {
    requireRoom(Array.isArray(state) && state.length > 0 && state.length <= 64 && state[0])
    const room = blank(state[0].room_id, state[0].sender)
    const checked = state.map((value) => {
      const origin = userParts(value?.sender).server
      const target = value.type === member ? userParts(value.state_key).server : undefined
      const destination = target && pin(target)
      const cosigner =
        target && destination && origin !== target && value.signatures?.[target]
          ? { serverName: target, keyId: destination.keyId, publicKey: destination.publicKey }
          : undefined
      const pdu = verifyPdu(value, origin, pin(origin), cosigner)
      addState(room, pdu)
      return pdu
    })
    return { room, checked }
  }
  async function local(user: string) {
    const parts = userParts(user)
    requireRoom(parts.server === server && (await active(parts.id)))
  }
  async function createRoom(creator: string, invitees: readonly string[], dynamic = false) {
    await local(creator)
    requireRoom(
      Array.isArray(invitees) && (dynamic || invitees.length > 0) && invitees.length <= 29,
    )
    const room = blank('!' + randomBytes(18).toString('base64url') + ':' + server, creator)
    const result: Pdu[] = []
    function add(type: string, content: Content, state_key = '') {
      const next = signNext(
        room,
        { sender: creator, type, content, state_key, origin_server_ts: Date.now() },
        server,
        signer,
      )
      addState(room, next)
      result.push(next)
    }
    add(create, { room_version: '11' })
    add(member, { membership: 'join' }, creator)
    add(levels, {
      users: { [creator]: 100 },
      users_default: 0,
      events_default: 0,
      state_default: 50,
      invite: 50,
      redact: 50,
      kick: 50,
      ban: 50,
    })
    add(rules, { join_rule: 'invite' })
    add(history, { history_visibility: 'shared' })
    add(guest, { guest_access: 'forbidden' })
    for (const user of invitees) {
      pin(userParts(user).server)
      add(member, { membership: 'invite' }, user)
    }
    return result
  }
  async function join(state: readonly Pdu[], user: string) {
    await local(user)
    const { room, checked } = verify(state)
    requireRoom(membership(room, user) === 'invite')
    const index = checked.findIndex((p) => p.type === member && p.state_key === user)
    if (userParts(checked[index].sender).server !== server)
      checked[index] = countersignPdu(checked[index], server, signer)
    checked.push(
      signNext(
        room,
        {
          type: member,
          content: { membership: 'join' },
          sender: user,
          state_key: user,
          origin_server_ts: Date.now(),
        },
        server,
        signer,
      ),
    )
    return checked
  }
  async function approved(state: readonly Pdu[]) {
    const { room } = verify(state)
    const hosts = new Set<string>()
    for (const event of room.events) {
      if (event.type !== member) continue
      const user = event.state_key!
      requireRoom(membership(room, user) === 'join')
      const host = userParts(user).server
      if (host === server) await local(user)
      hosts.add(host)
    }
    requireRoom(hosts.delete(server) && hosts.size > 0)
    room.graph!.destinations = [...hosts]
    return room
  }
  function dynamicBase(state: readonly Pdu[]) {
    const { room } = verify(state.slice(0, 6))
    // Pin the exact power and visibility policy used by dynamic rooms.
    requireRoom(
      room.events.map((e) => e.type).join() ===
        [create, member, levels, rules, history, guest].join(),
    )
    requireRoom(room.events[2].content.kick === 50)
    room.graph!.dynamic = true
    return room
  }
  return {
    create: createRoom,
    join,
    approved,
    dynamicBase,
    createDynamic: async (creator: string) => dynamicBase(await createRoom(creator, [], true)),
  }
}
