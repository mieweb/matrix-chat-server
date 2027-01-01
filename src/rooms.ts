import { clientEvent } from './federation/pdu.js'
import { resolvedState } from './federation/state-resolution.js'
import { randomBytes } from 'node:crypto'
import { MatrixError } from './errors.js'
import { isMediaMessageType, parseMxc } from './mxc.js'
import { localUserId } from './identity.js'
import type { Content, Room, RoomContext, RoomEvent } from './model.js'

const MEMBER = 'm.room.member'
const MESSAGE = 'm.room.message'
const REDACTION = 'm.room.redaction'

function check(ok: unknown, message = 'Invalid room request'): asserts ok {
  if (!ok) throw new MatrixError(400, 'M_INVALID_PARAM', message)
}
function permit(ok: boolean) {
  if (!ok) throw new MatrixError(403, 'M_FORBIDDEN', 'Room access denied')
}
function missing(): never {
  throw new MatrixError(404, 'M_NOT_FOUND', 'Room or event not found')
}
function object(value: unknown): value is Content {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function localTarget(ctx: RoomContext, target: unknown) {
  check(typeof target === 'string' && target.startsWith('@'), 'Expected a Matrix user ID')
  const id = target.slice(1).split(':', 1)[0]
  permit(localUserId(id, ctx.serverName) === target)
  return target
}

export function membership(room: Room, userId: string): string | undefined {
  const events = room.graph?.dynamic ? roomState(room) : room.events
  const value = events.findLast((e) => e.type === MEMBER && e.state_key === userId)?.content
    .membership
  return typeof value === 'string' ? value : undefined
}

export function roomState(room: Room): RoomEvent[] {
  if (room.graph?.dynamic) {
    const state = resolvedState(room)
    const { withdrawals } = room.graph
    if (!withdrawals) return state
    // A missing predecessor prevents graph admission, never revocation.
    // Historical authorization still uses the unmodified causal state.
    return state.map((e) => {
      const kick = withdrawals[e.event_id]
      return kick ? clientEvent(kick) : e
    })
  }
  const latest = new Map<string, RoomEvent>()
  for (const event of room.events) {
    if (event.state_key !== undefined)
      latest.set(JSON.stringify([event.type, event.state_key]), event)
  }
  return [...latest.values()]
}

// Local-only rooms use opaque IDs. Shared rooms derive IDs from signed events.
function opaqueId() {
  return randomBytes(32).toString('base64url')
}

function append(ctx: RoomContext, room: Room, type: string, content: Content, stateKey?: string) {
  // A remote clock cannot advance this sender’s edit timestamps.
  const previous = room.graph
    ? room.events.findLast((e) => e.sender === ctx.userId)
    : room.events.at(-1)
  const event: RoomEvent = {
    event_id: '$' + (type === 'm.room.create' ? room.id.slice(1) : opaqueId()),
    room_id: room.id,
    sender: ctx.userId,
    origin_server_ts: Math.max(ctx.now, (previous?.origin_server_ts ?? -1) + 1),
    type,
    content,
    ...(stateKey === undefined ? {} : { state_key: stateKey }),
  }
  if (stateKey === undefined && type !== REDACTION) ctx.validateEvent(room.events, event)
  if (room.graph) {
    if (!ctx.signEvent) throw new MatrixError(403, 'M_FORBIDDEN', 'Room federation disabled')
    ctx.signEvent(room, event)
  }
  room.events.push(event)
  return event
}

function reason(body: Content) {
  if (body.reason === undefined) return {}
  check(typeof body.reason === 'string')
  return { reason: body.reason }
}

function createRoom(ctx: RoomContext) {
  const { body, userId } = ctx
  if (body.room_version !== undefined && body.room_version !== '12')
    throw new MatrixError(
      400,
      'M_UNSUPPORTED_ROOM_VERSION',
      'Only the local version 12 pilot is available',
    )
  const { invite = [], creation_content = {}, initial_state = [] } = body
  check(
    (body.visibility === undefined || body.visibility === 'private') &&
      (body.preset === undefined || body.preset === 'private_chat') &&
      object(creation_content) &&
      Object.keys(creation_content).every(
        (k) => k === 'm.federate' && creation_content[k] === false,
      ) &&
      Array.isArray(initial_state) &&
      !initial_state.length &&
      body.power_level_content_override === undefined &&
      body.room_alias_name === undefined &&
      body.invite_3pid === undefined,
    'Only local private rooms with fixed permissions are supported',
  )
  check(
    Array.isArray(invite) && (body.is_direct === undefined || typeof body.is_direct === 'boolean'),
  )
  const room: Room = { id: '!' + opaqueId(), creator: userId, events: [] }
  const state = (type: string, content: Content, key = '') => append(ctx, room, type, content, key)
  state('m.room.create', { room_version: '12', 'm.federate': false })
  state(MEMBER, { membership: 'join' }, userId)
  // In v12 the creator has implicit unlimited power and is omitted from users.
  state('m.room.power_levels', {
    users_default: 0,
    events_default: 0,
    state_default: 50,
    invite: 50,
    kick: 50,
    redact: 50,
    events: { 'm.room.tombstone': 150 },
  })
  state('m.room.join_rules', { join_rule: 'invite' })
  // New members see earlier messages only after joining. Invitees cannot read.
  state('m.room.history_visibility', { history_visibility: 'shared' })
  state('m.room.guest_access', { guest_access: 'forbidden' })
  if (body.name !== undefined) {
    check(typeof body.name === 'string' && Buffer.byteLength(body.name) <= 255)
    state('m.room.name', { name: body.name })
  }
  if (body.topic !== undefined) {
    check(typeof body.topic === 'string')
    state('m.room.topic', { topic: body.topic })
  }
  for (const candidate of new Set(invite)) {
    const target = localTarget(ctx, candidate)
    check(target !== userId, 'The creator is already a member')
    state(MEMBER, { membership: 'invite', ...(body.is_direct ? { is_direct: true } : {}) }, target)
  }
  ctx.data.rooms.push(room)
  return { room_id: room.id }
}

function changeMembership(ctx: RoomContext, room: Room, action: string) {
  const { userId, body } = ctx
  const own = membership(room, userId)
  if (action === 'join' || action === 'leave') {
    permit(own === 'invite' || own === 'join')
    if (own !== action) append(ctx, room, MEMBER, { membership: action, ...reason(body) }, userId)
    return action === 'join' ? { room_id: room.id } : {}
  }
  permit(own === 'join' && userId === room.creator)
  const target = localTarget(ctx, body.user_id)
  const current = membership(room, target)
  permit(target !== userId)
  if (action === 'invite') {
    permit(current !== 'join')
    if (current === 'invite') return {}
  } else permit(current === 'invite' || current === 'join')
  append(
    ctx,
    room,
    MEMBER,
    { membership: action === 'kick' ? 'leave' : 'invite', ...reason(body) },
    target,
  )
  return {}
}

function messages(room: Room, query: URLSearchParams) {
  check(!query.has('filter'), 'History filters are unsupported')
  const dir = query.get('dir')
  check(dir === 'f' || dir === 'b', 'Specify dir=f or dir=b')
  const length = room.events.length
  function number(key: string, fallback: number) {
    const raw = query.get(key)
    if (raw === null) return fallback
    check(
      /^(0|[1-9]\d*)$/.test(raw) && Number.isSafeInteger(Number(raw)),
      'Invalid pagination parameter',
    )
    return Number(raw)
  }
  const forward = dir === 'f'
  const start = number('from', forward ? 0 : length)
  const to = number('to', forward ? length : 0)
  const limit = Math.min(number('limit', 10), 100)
  check(limit > 0 && start <= length && to <= length && (forward ? start <= to : start >= to))
  // A cursor denotes a gap in the append-only sequence, not a page number.
  const end = forward ? Math.min(start + limit, to) : Math.max(start - limit, to)
  const chunk = forward ? room.events.slice(start, end) : room.events.slice(end, start).reverse()
  return { start: String(start), chunk, ...(end === to ? {} : { end: String(end) }) }
}

function checkText(body: Content) {
  check(
    body.msgtype === 'm.text' && typeof body.body === 'string' && body.body.trim(),
    'Expected a non-empty m.text message',
  )
}
export function checkMessage(room: Room, sender: string, content: Content, mediaServer?: string) {
  if (mediaServer && isMediaMessageType(content.msgtype)) {
    check(typeof content.body === 'string' && content.body.trim())
    check(parseMxc(content.url)?.serverName === mediaServer, 'Expected a local MXC URL')
    check(content.info === undefined || object(content.info))
    const relation = content['m.relates_to']
    check(
      (relation === undefined || (object(relation) && relation.rel_type !== 'm.replace')) &&
        !('m.new_content' in content),
    )
    return
  }
  checkText(content)
  const relation = content['m.relates_to']
  check(relation === undefined || object(relation))
  if (relation?.rel_type !== 'm.replace') {
    check(!('m.new_content' in content), 'An edit needs an m.replace relation')
    return
  }
  const original = room.events.find((e) => e.event_id === relation.event_id)
  if (!original) missing()
  permit(original.sender === sender)
  check(
    original.type === MESSAGE &&
      // A concurrent federated redaction can already have erased the original
      // text and its msgtype. Only a known attachment is ineligible here.
      !isMediaMessageType(original.content.msgtype) &&
      !original.unsigned?.redacted_because &&
      !('m.new_content' in original.content),
    'Invalid edit target',
  )
  const replacement = content['m.new_content']
  check(object(replacement) && !('m.new_content' in replacement))
  checkText(replacement)
}

function send(ctx: RoomContext, room: Room) {
  const { data, userId, deviceId, path, body } = ctx
  const [, , action, target, txnId] = path
  check(txnId && target && Buffer.byteLength(txnId) <= 255)
  // A transaction belongs to one user/device and the full decoded PUT path.
  const key = JSON.stringify([userId, deviceId, ...path])
  const retry = data.transactions[key]
  if (retry) return { event_id: retry }
  let event: RoomEvent
  if (action === 'redact' || target === REDACTION) {
    const id = action === 'redact' ? target : body.redacts
    const original = room.events.find((e) => e.event_id === id)
    if (!original) missing()
    permit(original.sender === userId || room.creator === userId)
    check(
      original.state_key === undefined && original.type !== REDACTION,
      'Cannot redact state or redaction events',
    )
    event = append(ctx, room, REDACTION, { redacts: id, ...reason(body) })
    original.content = {}
    original.unsigned = { redacted_because: original.unsigned?.redacted_because ?? event }
  } else {
    // The host validator must opt into any non-Matrix extension.
    check(
      target === MESSAGE || /^(?!m\.)[a-z0-9-]+(?:\.[a-z0-9_-]+)+$/.test(target),
      'Unsupported event type',
    )
    const content = { ...body }
    delete content.sender
    if (target === MESSAGE)
      checkMessage(
        room,
        userId,
        content,
        ctx.mediaEnabled && !room.graph ? ctx.serverName : undefined,
      )
    event = append(ctx, room, target, content)
  }
  data.transactions[key] = event.event_id
  return { event_id: event.event_id }
}

export function handleRoom(ctx: RoomContext): Content | RoomEvent[] | undefined {
  const { method, path, query, data, userId } = ctx
  const [route, id, op, arg, key = ''] = path
  if (method === 'POST' && route === 'createRoom' && path.length === 1) return createRoom(ctx)
  const join = method === 'POST' && route === 'join' && path.length === 2
  const memberAction =
    method === 'POST' && path.length === 3 && ['join', 'leave', 'invite', 'kick'].includes(op)
  const write = method === 'PUT' && path.length === 5 && (op === 'send' || op === 'redact')
  const read =
    method === 'GET' &&
    ((op === 'state' && path.length <= 5) ||
      (op === 'event' && path.length === 4) ||
      (path.length === 3 && (op === 'messages' || op === 'members')))
  if (!join && (route !== 'rooms' || !(memberAction || write || read))) return
  const room = data.rooms.find((r) => r.id === id)
  if (!room) missing()
  if (join || memberAction) {
    // The signed membership of a provisioned room is fixed for this pilot.
    permit(!room.graph)
    return changeMembership(ctx, room, join ? 'join' : op)
  }
  permit(membership(room, userId) === 'join')
  if (write) return send(ctx, room)
  if (op === 'messages') return messages(room, query)
  if (op === 'event') {
    const event = room.events.find((e) => e.event_id === arg)
    return event ? { ...event } : missing()
  }
  if (op === 'members') {
    check(!query.has('at'), 'Historical membership queries are unsupported')
    const include = query.get('membership')
    const exclude = query.get('not_membership')
    return {
      chunk: roomState(room).filter(
        (e) =>
          e.type === MEMBER &&
          (!include || e.content.membership === include) &&
          e.content.membership !== exclude,
      ),
    }
  }
  if (op === 'state') {
    const state = roomState(room)
    if (path.length === 3) return state
    const event = state.find((e) => e.type === arg && e.state_key === key)
    if (!event) missing()
    return query.get('format') === 'event' ? { ...event } : event.content
  }
}
