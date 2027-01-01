import { clientEvent } from './federation/pdu.js'
import type { federation } from './federation/index.js'
import { userParts, type devices } from './federation/devices.js'
import { roomStore, type State } from './room-store.js'
import { createHash } from 'node:crypto'
import { RECONFIRM, validReconfirmation } from './revisions.js'
import { recordNotices, delivery } from './notifications.js'
import { setTimeout as delay } from 'node:timers/promises'
import { filters } from './filters.js'
import { urlPreviews } from './url-preview.js'
import { clientSetup } from './client-setup.js'
import { MatrixError } from './errors.js'
import { handleRoom, membership, roomState } from './rooms.js'
import { payload } from './request.js'
import type { Content, Room, RoomEvent } from './model.js'
import type { Options } from './index.js'

type Resolve = (headers: Headers) => Promise<{ user_id: string; device_id: string }>
type Allowed = (method: string, path: string[]) => Promise<boolean>
const denied = () => new MatrixError(403, 'M_FORBIDDEN', 'Access denied')
const bad = () => new MatrixError(400, 'M_INVALID_PARAM', 'Invalid request or cursor')

function segments(pathname: string) {
  try {
    return pathname.slice('/_matrix/client/v3/'.length).split('/').map(decodeURIComponent)
  } catch {
    throw bad()
  }
}

function validateEvent(previous: RoomEvent[], next: RoomEvent) {
  if (next.type === 'm.room.message') return
  if (next.type !== RECONFIRM)
    throw new MatrixError(400, 'M_INVALID_PARAM', 'Unsupported event type')
  if (!validReconfirmation(next.room_id, previous, next.sender, next.content))
    throw new MatrixError(
      409,
      'M_INVALID_PARAM',
      'The reply or its context is no longer valid for this author',
    )
}

// The cursor is an append offset. Compute the graph heads at that offset
// instead of treating the last membership event to arrive as authoritative.
function stateAtStart(room: Room, start: number) {
  const events = room.events.slice(0, start)
  const graph = room.graph
  if (!graph?.dynamic) return roomState({ ...room, events })
  const heads = new Set<string>()
  for (const event of events) {
    for (const id of graph.links[event.event_id].prev) heads.delete(id)
    heads.add(event.event_id)
  }
  return roomState({ ...room, graph: { ...graph, heads: [...heads] } })
}

// The room document's version is a local sync position. Room pagination uses
// offsets within a single append-only timeline, independent of other rooms.
async function sync(
  data: State,
  version: number,
  userId: string,
  allowed: Allowed,
  query: URLSearchParams,
  limit: number,
  deviceId: string,
  inbox?: ReturnType<typeof devices>,
) {
  const since = query.get('since')
  const cursor = since?.match(/^s(\d+)(?:\.([A-Za-z0-9_-]{43}))?(?:~([A-Za-z0-9_-]{32}))?$/)
  if (since !== null && (!cursor || Number(cursor[1]) > version)) throw bad()
  if (!inbox && cursor?.[3]) throw bad()
  const visibleRooms = []
  const hidden = []
  const invited = (data.invitations ?? []).filter((i) => i.invite.state_key === userId)
  const waiting: Room[] = invited.map(({ create, invite }) => ({
    id: create.room_id,
    creator: create.sender,
    events: [clientEvent(create), clientEvent(invite)],
  }))
  for (const room of [
    ...data.rooms.filter((r) => !waiting.some((i) => i.id === r.id)),
    ...waiting,
  ]) {
    const state = roomState(room)
    const member = state.find((e) => e.type === 'm.room.member' && e.state_key === userId)
    if (!member) continue
    // Pending remote invitations are projected by waiting above. A graph
    // copy delivered to a co-resident can outlive a local decline.
    if (
      room.graph?.dynamic &&
      member.content.membership === 'invite' &&
      userParts(room.creator).server !== userParts(userId).server
    )
      continue
    if (await allowed('GET', ['rooms', room.id, 'messages']))
      visibleRooms.push({ room, member, state })
    else hidden.push(room.id)
  }
  // A host policy change may restore access without writing a Matrix event.
  // Bind the cursor to the denied room set so it can't skip intervening edits.
  const scope = hidden.length
    ? createHash('sha256').update(JSON.stringify(hidden)).digest('base64url')
    : undefined
  const reset = since !== null && cursor?.[2] !== scope
  const after = reset ? 0 : Number(cursor?.[1] ?? 0)
  const changes = (event: RoomEvent) => data.positions[event.event_id] > after
  const join: Content = {},
    invite: Content = {},
    leave: Content = {}
  const useAfter = query.get('use_state_after') === 'true'
  for (const { room, member, state } of visibleRooms) {
    const status = member.content.membership
    if (status === 'invite' && changes(member)) {
      const inviteState = state.filter((e) => e.type !== 'm.room.member' || e.state_key === userId)
      invite[room.id] = {
        invite_state: {
          events: inviteState.map(({ sender, type, state_key, content }) => ({
            sender,
            type,
            state_key,
            content,
          })),
        },
      }
    }
    if (status === 'leave' && changes(member) && since !== null)
      leave[room.id] = {
        ...(useAfter
          ? { state_after: { events: [member] } }
          : limit === 0
            ? { state: { events: [member] } }
            : {}),
        timeline: { events: limit === 0 ? [] : [member], limited: limit === 0 },
      }
    if (status !== 'join') continue
    const full = changes(member) || query.get('full_state') === 'true'
    const events = full ? room.events : room.events.filter(changes)
    // A withdrawal can change a co-resident's membership view before
    // the missing parent is available to install in the timeline.
    if (!full && !events.length && !(room.graph?.withdrawals && state.some(changes))) continue
    let visible = events.slice(Math.max(0, events.length - limit))
    if (room.graph?.dynamic && !useAfter) {
      // A legacy client applies timeline state in arrival order. If doing
      // so would overwrite a winner, send a limited timeline starting after
      // the conflict, with the authoritative state at that boundary.
      const tail = roomState({ ...room, graph: undefined, events: visible })
      if (tail.some((e) => !state.includes(e)))
        visible = visible.slice(visible.findLastIndex((e) => e.state_key !== undefined) + 1)
    }
    const start = room.events.length - visible.length
    join[room.id] = {
      timeline: {
        events: visible,
        limited: visible.length !== events.length,
        prev_batch: String(start),
      },
      ...(useAfter
        ? { state_after: { events: state } }
        : {
            state: {
              events: stateAtStart(room, start).filter(
                (e) => full || room.graph?.dynamic || changes(e),
              ),
            },
          }),
      ephemeral: { events: [] },
      account_data: { events: [] },
    }
  }
  const notices = (data.notices ?? [])
    .filter((n) => n.recipient === userId && join[n.roomId] && data.positions[n.editId] > after)
    .map((n) => ({
      type: 'org.mieweb.superchat.review',
      content: { room_id: n.roomId, edit_id: n.editId },
    }))
  const rooms = { join, invite, leave }
  const pending = await inbox?.read(userId, deviceId, cursor?.[3])
  const changed =
    !!pending?.events.length ||
    reset ||
    Object.values(rooms).some((group) => Object.keys(group).length)
  return {
    changed,
    body: {
      next_batch:
        's' + version + (scope ? '.' + scope : '') + (pending?.next ? '~' + pending.next : ''),
      ...(reset && { 'org.mieweb.superchat.reset': true }),
      rooms,
      account_data: { events: notices },
      presence: { events: [] },
      to_device: { events: pending?.events ?? [] },
    },
  }
}

export function timeline<S>(
  options: Options<S>,
  { resolve, isActive }: { resolve: Resolve; isActive: (id: string) => Promise<boolean> },
  native?: ReturnType<typeof federation>,
) {
  const { serverName, identity, storage } = options
  const inbox = native?.devices
  const preview = urlPreviews(options.urlPreview, serverName)
  const mediaPath = ['media', 'preview_url']
  const { read: readRooms, commit } = roomStore(serverName, storage)
  // Even a read can finalize a journal. Enforce strict restore policy
  // before sync, client transactions and background notice delivery.
  const beforeRecovery = native?.beforeRecovery
  const read = beforeRecovery
    ? async (only?: string) => {
        await beforeRecovery()
        return readRooms(only)
      }
    : readRooms
  const route = async (request: Request, url: URL, media?: string[]) => {
    const { method, headers, signal } = request
    const path = media ?? segments(url.pathname)
    const query = url.searchParams
    const body = method === 'GET' ? {} : await payload(request)
    const watching = method === 'GET' && path.length === 1 && path[0] === 'sync'
    const timeout = watching ? Number(query.get('timeout') ?? 0) : 0
    if (!Number.isSafeInteger(timeout) || timeout < 0) throw bad()
    const deadline = Date.now() + Math.min(timeout, 30_000)
    let limit: number | undefined
    let conflicts = 0
    for (;;) {
      const { user_id: userId, device_id: deviceId } = await resolve(headers)
      const actor = userId.slice(1, userId.indexOf(':'))
      const allowed: Allowed = async (method, path) =>
        identity.authorize ? identity.authorize(actor, { method, path: [...path] }) : true
      if (!(await allowed(method, path))) throw denied()
      if (inbox && method === 'PUT' && path.length === 3 && path[0] === 'sendToDevice')
        return inbox.enqueue(userId, deviceId, path[1], path[2], body)
      if (media) {
        if (!preview) throw denied()
        if (media[1] === 'thumbnail') {
          if (!(await allowed('GET', mediaPath))) throw denied()
          return preview.read(media[2], media[3], query, userId)
        }
        return preview.lookup(query, userId, signal)
      }
      const setup = await clientSetup(
        method,
        path,
        async () => !!preview && allowed('GET', mediaPath),
      )
      if (setup) return setup
      if (path[0] === 'user' && path[2] === 'filter')
        return filters(storage, serverName, userId).route(method, path, body)
      // Message transactions include the room ID. Keep the rest of the
      // directory untouched when projecting a single room for a client.
      const only =
        (method === 'GET' || method === 'PUT') && path[0] === 'rooms' ? path[1] : undefined
      const { data, version } = await read(only)
      if (watching) {
        limit ??= await filters(storage, serverName, userId).limit(query)
        const { body: result, changed } = await sync(
          data,
          version,
          userId,
          allowed,
          query,
          limit,
          deviceId,
          inbox,
        )
        if (!query.has('since') || changed || Date.now() >= deadline) {
          await resolve(headers)
          return result
        }
        await delay(Math.min(200, Math.max(1, deadline - Date.now())), undefined, { signal })
        continue
      }
      if (method === 'GET' && path[0] === 'joined_rooms' && path.length === 1) {
        const joined_rooms = []
        for (const room of data.rooms)
          if (
            membership(room, userId) === 'join' &&
            (await allowed('GET', ['rooms', room.id, 'messages']))
          )
            joined_rooms.push(room.id)
        return { joined_rooms }
      }
      const membershipApi = native?.api.rooms?.membership
      if (
        method === 'POST' &&
        membershipApi &&
        (data.rooms.some((r) => r.id === path[1] && r.graph?.dynamic) ||
          data.invitations?.some(
            (i) => i.invite.room_id === path[1] && i.invite.state_key === userId,
          ))
      ) {
        const action =
          path.length === 2 && path[0] === 'join'
            ? 'join'
            : path.length === 3 && path[0] === 'rooms'
              ? path[2]
              : undefined
        if (action === 'join' || action === 'leave') {
          await membershipApi[action](path[1], userId)
          return action === 'join' ? { room_id: path[1] } : {}
        }
        if (action === 'invite' || action === 'kick') {
          if (typeof body.user_id !== 'string' || body.user_id === userId) throw bad()
          await membershipApi[action](path[1], userId, body.user_id)
          return {}
        }
      }
      if (method === 'PUT' && data.rooms.some((r) => r.graph && r.id === path[1]))
        await native?.api.ready()
      const result = handleRoom({
        mediaEnabled: !!options.media,
        data,
        method,
        path,
        body,
        query,
        userId,
        deviceId,
        serverName,
        now: Date.now(),
        signEvent: native?.shared?.signEvent,
        validateEvent,
      })
      if (result === undefined) throw new MatrixError(404, 'M_UNRECOGNIZED', 'Unknown endpoint')
      if (method === 'GET') return result
      const added = data.rooms.flatMap((room) =>
        room.events.filter((e) => !data.positions[e.event_id]),
      )
      if (!added.length) return result
      for (const event of added) {
        if (event.type === 'm.room.member' && event.content.membership === 'invite') {
          const id = event.state_key!.slice(1).split(':')[0]
          if (!(await isActive(id))) throw denied()
        }
        data.positions[event.event_id] = version + 1
        await recordNotices(data, event, serverName, options.push)
      }
      await resolve(headers)
      if (await commit(data, version, only)) return result
      // Only a definite CAS loss may retry. Re-evaluate both host policy and
      // membership, preserving the original event references and transaction.
      if (++conflicts >= 12)
        throw new MatrixError(503, 'M_UNKNOWN', 'Concurrent writes, retry later')
      await delay(conflicts * 2, undefined, { signal })
    }
  }
  return { route, read, deliverPending: delivery(options, read, commit, isActive) }
}
