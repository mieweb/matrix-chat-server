import type { Content, Room } from '../model.js'
import type { roomStore, State } from '../room-store.js'
import { retireNotices } from '../notifications.js'
import { resolvedState } from './state-resolution.js'
import { membership } from '../rooms.js'
import { userParts } from './devices.js'
import { fetchHistory } from './history.js'
import { allowedMembership, applyMembership, hasResident, member } from './member-events.js'
import { countersignPdu, eventId, signPdu, verifyPdu, type Pdu, type PduInput } from './pdu.js'
import { checkAuth, requireRoom, template, type roomSetup } from './room-graph.js'
import type { Signer } from './signing.js'
import type { connection } from './transport.js'

type Peer = ReturnType<typeof connection>
type Pin = Pick<Peer, 'keyId' | 'publicKey'>
export type Invitation = { create: Pdu; invite: Pdu; reply?: Pdu }
type Action = 'invite' | 'join' | 'leave'

export function membershipPath(method: string, path: string) {
  const route =
    method === 'GET'
      ? /^\/_matrix\/federation\/v1\/(make_join|make_leave)\/([^/]+)\/([^/]+)$/
      : method === 'PUT'
        ? /^\/_matrix\/federation\/v2\/(invite|send_join|send_leave)\/([^/]+)\/([^/]+)$/
        : undefined
  const match = route?.exec(path)
  if (!match) return
  try {
    return { action: match[1], id: decodeURIComponent(match[2]), ref: decodeURIComponent(match[3]) }
  } catch {
    requireRoom(false)
  }
}
const endpoint = (path: string, id: string, ref: string) =>
  '/_matrix/federation/' + path + '/' + encodeURIComponent(id) + '/' + encodeURIComponent(ref)

function findRoom(data: State, id: string) {
  const room = data.rooms.find((r) => r.id === id)
  requireRoom(room?.graph?.dynamic)
  return room
}

function invitation(data: State, id: string, user: string) {
  return data.invitations?.find((i) => i.invite.room_id === id && i.invite.state_key === user)
}

// Bind cancellation to this exact invitation and signed response. An old
// removal cannot erase a subsequent decision for the same user.
export function withdrawnJoin(data: State, event: Pdu) {
  if (event.type !== member || event.content.membership !== 'leave' || !event.state_key) return
  const pending = invitation(data, event.room_id, event.state_key)
  const reply = pending?.reply
  if (
    !pending ||
    !reply ||
    reply.content.membership !== 'join' ||
    event.sender !== pending.create.sender ||
    event.depth <= reply.depth ||
    !event.prev_events.length ||
    !event.auth_events.includes(eventId(pending.create)) ||
    !event.auth_events.includes(eventId(reply))
  )
    return
  return pending
}

// A send_join acknowledgement can be lost before the invited server has a
// room graph. A subsequent kick makes backfill unavailable by design. Only
// withdraw that pending decision. Never install an event or grant access
// using this shortcut. Both signatures have already been verified by receive.
export function pendingWithdrawal(data: State, origin: string, events: Pdu[]) {
  const [event] = events
  if (events.length !== 1 || userParts(event.sender).server !== origin) return
  const pending = withdrawnJoin(data, event)
  if (!pending?.reply) return
  const room = data.rooms.find((r) => r.id === event.room_id)
  const join = eventId(pending.reply)
  if (room && (!room.graph?.dynamic || room.graph.links[join])) return
  // Prefer verified backfill whenever another resident can still read history.
  // Their local grant can be stale if both removals are in the same FIFO.
  const resident = room && hasResident(room, userParts(event.state_key).server)
  return { pending, join, graph: room?.graph, resident }
}

// The creator can revoke one local account even when the recipient
// can no longer backfill a missing parent. Both signatures are verified by
// receive. Check the exact existing grant and the immutable power policy.
// This evidence cannot authorize another event or become a graph head.
export function gapWithdrawal(data: State, server: string, origin: string, events: Pdu[]) {
  const [event] = events
  if (
    events.length !== 1 ||
    event.type !== member ||
    event.content.membership !== 'leave' ||
    event.sender === event.state_key ||
    userParts(event.state_key).server !== server ||
    userParts(event.sender).server !== origin
  )
    return
  const room = data.rooms.find((r) => r.id === event.room_id)
  const graph = room?.graph
  if (
    !room ||
    !graph?.dynamic ||
    event.sender !== room.creator ||
    !event.prev_events.some((id) => !graph.links[id])
  )
    return
  const before = { ...room, graph: undefined, events: resolvedState(room) }
  const grant = before.events.find(
    (e) => e.type === member && e.content.membership === 'join' && e.state_key === event.state_key,
  )
  if (!grant || !event.auth_events.includes(grant.event_id)) return
  const join = grant.event_id
  const previous = graph.withdrawals?.[join]
  checkAuth(before, event)
  requireRoom(
    allowedMembership(before, event) &&
      event.depth > graph.links[join].depth &&
      event.prev_events.every((id) => !graph.links[id] || graph.links[id].depth < event.depth) &&
      (!previous || eventId(previous) === eventId(event)),
  )
  return { graph, join }
}

function makeEvent(room: Room, sender: string, target: string, action: Action) {
  const data = {
    type: member,
    sender,
    state_key: target,
    content: { membership: action },
    origin_server_ts: Date.now(),
  }
  requireRoom(allowedMembership(room, data))
  return template(room, data)
}

function checkReply(pdu: PduInput, id: string, user: string, action: string) {
  requireRoom(
    pdu?.room_id === id &&
      pdu.sender === user &&
      pdu.state_key === user &&
      pdu.type === member &&
      pdu.content?.membership === action,
  )
}

// Fan out the change to the previous residents, including the server that
// was kicked. Further events go only to the resulting joined hosts.
function publish(room: Room, pdu: Pdu, server: string, data: State, position: number) {
  const graph = room.graph!
  const before = graph.destinations
  applyMembership(room, pdu, server)
  if (pdu.content.membership === 'leave' && membership(room, pdu.state_key!) === 'leave')
    retireNotices(data, pdu)
  const id = eventId(pdu)
  data.positions[id] = position
  for (const destination of before) graph.pending.push({ destination, eventId: id, pdu })
}

// A retried send_join must return the state before that exact join, even
// after further traffic. It may never release history after a later removal.
function joinResponse(room: Room, pdu: Pdu, server: string) {
  const graph = room.graph!
  const state = resolvedState(room, pdu.prev_events).map((e) => graph.pdus![e.event_id])
  const auth = new Set(state.flatMap((p) => p.auth_events))
  for (const id of auth) for (const parent of graph.links[id].auth) auth.add(parent)
  return {
    origin: server,
    state,
    auth_chain: [...auth].map((id) => graph.pdus![id]),
    members_omitted: false,
  }
}

export function dynamicMembership(
  server: string,
  store: ReturnType<typeof roomStore>,
  signer: Signer,
  peer: (server: string) => Peer,
  pin: (server: string) => Pin,
  setup: ReturnType<typeof roomSetup>,
  active: (id: string) => Promise<boolean>,
  ready: () => Promise<void>,
  applyBatch: (data: State, position: number, events: Pdu[]) => Promise<number>,
) {
  async function local(user: string) {
    const parts = userParts(user)
    requireRoom(parts.server === server && (await active(parts.id)))
  }

  async function create(creator: string) {
    await ready()
    const room = await setup.createDynamic(creator)
    await store.update(async (data, position) => {
      requireRoom(!data.rooms.some((r) => r.id === room.id))
      data.rooms.push(room)
      for (const e of room.events) data.positions[e.event_id] = position
      return true
    })
    return room.id
  }

  async function invite(
    id: string,
    creator: string,
    target: string,
    onDispatch?: (pending: boolean) => void,
  ) {
    await ready()
    await local(creator)
    const destination = userParts(target).server
    const room = findRoom((await store.read()).data, id)
    requireRoom(creator === room.creator && membership(room, creator) === 'join')
    if (membership(room, target) === 'invite') return
    let event = signPdu(makeEvent(room, creator, target, 'invite'), server, signer)
    if (destination === server) await local(target)
    else {
      const remote = peer(destination)
      const result = await remote.signed(
        endpoint('v2/invite', id, eventId(event)),
        {
          room_version: '11',
          event,
          invite_room_state: [room.graph!.pdus![room.events[0].event_id]],
        },
        'PUT',
        onDispatch,
      )
      const signed = verifyPdu(result.event, server, pin(server), {
        ...remote,
        serverName: destination,
      })
      requireRoom(eventId(signed) === eventId(event))
      event = signed
    }
    await store.update(async (data, position) => {
      await local(creator)
      const current = findRoom(data, id)
      if (current.graph!.links[eventId(event)]) return false
      publish(current, event, server, data, position)
      return true
    })
  }

  async function receiveInvite(origin: string, id: string, ref: string, body: Content) {
    const { invite_room_state: state } = body
    requireRoom(body.room_version === '11' && Array.isArray(state) && state.length === 1)
    const create = verifyPdu(state[0], origin, pin(origin))
    const pdu = verifyPdu(body.event, origin, pin(origin))
    requireRoom(
      create.type === 'm.room.create' &&
        create.state_key === '' &&
        create.room_id === id &&
        create.sender === pdu.sender &&
        create.content['m.federate'] !== false &&
        create.prev_events.length === 0 &&
        id.slice(id.indexOf(':') + 1) === origin &&
        pdu.type === member &&
        pdu.content.membership === 'invite' &&
        pdu.room_id === id &&
        eventId(pdu) === ref &&
        pdu.auth_events.includes(eventId(create)) &&
        !('third_party_invite' in pdu.content) &&
        !('join_authorised_via_users_server' in pdu.content),
    )
    const user = pdu.state_key!
    await local(user)
    const event = countersignPdu(pdu, server, signer)
    await store.update(async (data, position) => {
      const current = data.rooms.find((r) => r.id === id)
      requireRoom(
        !current || (current.graph?.dynamic && current.events[0].event_id === eventId(create)),
      )
      const old = invitation(data, id, user)
      if (old && eventId(old.invite) === ref) return false
      requireRoom(
        !old?.reply && !data.positions[ref] && (!current || membership(current, user) !== 'join'),
      )
      const pending = (data.invitations ??= [])
      if (old) pending.splice(pending.indexOf(old), 1)
      pending.push({ create, invite: event })
      data.positions[ref] = position
      return true
    })
    return { event }
  }

  async function route(
    origin: string,
    path: NonNullable<ReturnType<typeof membershipPath>>,
    query: URLSearchParams,
    body: Content = {},
  ) {
    const { action, id, ref } = path
    if (action === 'invite') return receiveInvite(origin, id, ref, body)
    const status = action.endsWith('_join') ? 'join' : 'leave'
    if (action.startsWith('make_')) {
      const room = findRoom((await store.read()).data, id)
      requireRoom(
        userParts(ref).server === origin &&
          userParts(room.creator).server === server &&
          membership(room, room.creator) === 'join' &&
          membership(room, ref) === 'invite',
      )
      if (status === 'join') requireRoom(query.getAll('ver').includes('11'))
      return { room_version: '11', event: { ...makeEvent(room, ref, ref, status), origin: server } }
    }
    const pdu = verifyPdu(body, origin, pin(origin))
    checkReply(pdu, id, pdu.sender, status)
    requireRoom(eventId(pdu) === ref)
    let response: Content = {}
    await store.update(async (data, position) => {
      const room = findRoom(data, id)
      requireRoom(
        userParts(room.creator).server === server && membership(room, room.creator) === 'join',
      )
      const retry = !!room.graph!.links[ref]
      if (!retry) {
        requireRoom(membership(room, pdu.sender) === 'invite')
        publish(room, pdu, server, data, position)
      }
      if (status === 'join') {
        requireRoom(
          resolvedState(room).some((e) => e.event_id === ref && e.content.membership === 'join'),
        )
        response = joinResponse(room, pdu, server)
      }
      return !retry
    })
    return response
  }

  // Store the signed answer before sending it. A restart or lost response
  // can repeat the same event ID without generating a second join.
  async function answer(entry: Invitation, user: string, status: 'join' | 'leave') {
    const { room_id: id, sender } = entry.invite
    const remote = peer(userParts(sender).server)
    let reply = entry.reply
    if (!reply) {
      const result = await remote.signed(
        endpoint('v1/make_' + status, id, user) + (status === 'join' ? '?ver=11' : ''),
      )
      const raw = result.event as PduInput
      requireRoom(result.room_version === '11')
      checkReply(raw, id, user, status)
      requireRoom(Array.isArray(raw.auth_events) && raw.auth_events.includes(eventId(entry.invite)))
      const { room_id, type, state_key, depth, auth_events, prev_events } = raw
      const signed = signPdu(
        {
          room_id,
          type,
          state_key,
          depth,
          auth_events,
          prev_events,
          content: { membership: status },
          sender: user,
          origin: server,
          origin_server_ts: Date.now(),
        },
        server,
        signer,
      )
      await store.update(async (data) => {
        const saved = invitation(data, id, user)
        requireRoom(saved && eventId(saved.invite) === eventId(entry.invite))
        reply = saved.reply ?? signed
        if (saved.reply) return false
        saved.reply = signed
        return true
      })
    }
    requireRoom(reply && reply.content.membership === status)
    const ref = eventId(reply)
    const response = await remote.signed(endpoint('v2/send_' + status, id, ref), reply)
    const events = status === 'join' ? await fetchHistory(id, remote, pin, new Set(), [ref]) : []
    await store.update(async (data, position) => {
      await local(user)
      const saved = invitation(data, id, user)
      requireRoom(saved?.reply && eventId(saved.reply) === ref)
      if (status === 'join') {
        requireRoom(
          response.origin === userParts(sender).server &&
            Array.isArray(response.state) &&
            Array.isArray(response.auth_chain) &&
            !response.members_omitted,
        )
        // Never install the resident's claimed state directly. Reconstruct
        // the join's causal history using verified, authorized PDUs.
        const base = setup.dynamicBase(events)
        requireRoom(base.creator === sender && base.events[0].event_id === eventId(entry.create))
        let room = data.rooms.find((r) => r.id === id)
        if (!room) {
          room = base
          if (data.bootstrapWithdrawals?.[id]) {
            room.graph!.withdrawals = data.bootstrapWithdrawals[id]
            delete data.bootstrapWithdrawals[id]
          }
          data.rooms.push(room)
          for (const e of room.events) data.positions[e.event_id] = position
        }
        requireRoom(room.graph?.dynamic && room.graph.base === base.graph!.base)
        await applyBatch(data, position, events.slice(6))
        requireRoom(
          !Object.values(room.graph.withdrawals ?? {}).some((kick) => kick.state_key === user) &&
            room.graph.links[ref] &&
            room.graph.links[eventId(entry.invite)] &&
            membership(room, user) === 'join',
        )
      }
      data.invitations = data.invitations!.filter((i) => i !== saved)
      return true
    })
  }

  async function change(id: string, user: string, action: 'join' | 'leave', target = user) {
    await ready()
    await local(user)
    const pending = invitation((await store.read()).data, id, user)
    if (pending && target === user) return answer(pending, user, action)
    await store.update(async (data, position) => {
      const room = findRoom(data, id)
      if (user !== target)
        requireRoom(
          action === 'leave' && room.creator === user && membership(room, target) === 'join',
        )
      const state = membership(room, target)
      if (user === target && state === action) return false
      requireRoom(action === 'leave' || userParts(room.creator).server === server)
      const pdu = signPdu(makeEvent(room, user, target, action), server, signer)
      publish(room, pdu, server, data, position)
      return true
    })
  }

  return {
    route,
    api: {
      create,
      invite,
      async invites(user: string) {
        await ready()
        await local(user)
        return ((await store.read()).data.invitations ?? [])
          .filter((i) => i.invite.state_key === user)
          .map((i) => ({ room_id: i.invite.room_id, sender: i.invite.sender }))
      },
      join: (id: string, user: string) => change(id, user, 'join'),
      leave: (id: string, user: string) => change(id, user, 'leave'),
      async kick(id: string, creator: string, target: string) {
        requireRoom(creator !== target)
        return change(id, creator, 'leave', target)
      },
    },
  }
}
