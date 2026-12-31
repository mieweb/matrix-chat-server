import { dynamicMembership, gapWithdrawal, pendingWithdrawal, withdrawnJoin } from './membership.js'
import {
  applyMembership,
  hasResident,
  member,
  refreshDestinations,
  usesCurrentMembership,
} from './member-events.js'
import { userParts } from './devices.js'
import { createHash } from 'node:crypto'
import type { Content, Room, RoomEvent } from '../model.js'
import { MatrixError } from '../errors.js'
import { checkMessage, membership } from '../rooms.js'
import { RECONFIRM, validReconfirmation } from '../revisions.js'
import { recordNotices, retireNotices, type PushHook } from '../notifications.js'
import { fetchHistory, historyResponse, requirePartner } from './history.js'
import { roomStore, type State } from '../room-store.js'
import type { Storage } from '../storage.js'
import { deliveryBatchSize, roomTransactionId, type outbox } from './outbox.js'
import { publicKey, type Signer } from './signing.js'
import { clientEvent, eventId, verifyPdu, type Pdu } from './pdu.js'
import { causalHistory, link, requireRoom, roomSetup, signNext } from './room-graph.js'
import { BackfillDenied, type connection } from './transport.js'

const invalid = () => new MatrixError(400, 'M_INVALID_PARAM', 'Unsupported room transaction')

// A peer may have signed a confirmation before a parallel branch scrubbed
// its evidence. Preserve that position in the graph so later messages can
// arrive. Never infer consent from erased content. Projection checks every
// item again against the current, visible revision IDs.
function checkReview(room: Room, history: RoomEvent[], event: RoomEvent, scrubbed: Set<string>) {
  const { sender, content } = event
  if (validReconfirmation(room.id, history, sender, content)) return
  requireRoom(scrubbed.size && Array.isArray(content.replies) && content.replies.length)
  const byId = new Map(history.map((e) => [e.event_id, e]))
  const distinct = new Set<string>()
  const intact = []
  for (const item of content.replies) {
    requireRoom(
      item && !distinct.has(item.event_id) && Array.isArray(item.context) && item.context.length,
    )
    distinct.add(item.event_id)
    const target = byId.get(item.event_id)
    requireRoom(target?.sender === sender && byId.get(item.revision_id)?.sender === sender)
    const ids = [item, ...item.context].flatMap((ref) => [ref?.event_id, ref?.revision_id])
    requireRoom(ids.every((id) => byId.get(id)?.type === 'm.room.message'))
    if (!ids.some((id) => scrubbed.has(id))) intact.push(item)
  }
  requireRoom(!intact.length || validReconfirmation(room.id, history, sender, { replies: intact }))
}

function apply(room: Room, pdu: Pdu, event: RoomEvent, erasedBy?: Pdu) {
  const history = causalHistory(room, pdu)
  const soft =
    room.graph?.dynamic &&
    (membership(room, event.sender) !== 'join' || !usesCurrentMembership(room, pdu))
  const removed = new Set(
    history.filter((e) => e.type === 'm.room.redaction').map((e) => e.content.redacts),
  )
  const scrubbed = new Set(
    history
      .filter((e) => e.unsigned?.redacted_because && !removed.has(e.event_id))
      .map((e) => e.event_id),
  )
  if (erasedBy) {
    requireRoom(
      (event.type === 'm.room.message' || event.type === RECONFIRM) &&
        event.state_key === undefined &&
        erasedBy.content.redacts === event.event_id,
    )
    // Authorization of the redaction is checked below before commit. Never
    // project an erased predecessor as evidence of a review.
    event.unsigned = { redacted_because: clientEvent(erasedBy) }
  } else {
    switch (event.type) {
      case 'm.room.message':
        // A concurrent redaction may already have scrubbed the target locally.
        // Validate the edit's authorship without restoring any deleted content.
        const visible = history.map((e) =>
          scrubbed.has(e.event_id) ? { ...e, unsigned: undefined } : e,
        )
        checkMessage({ ...room, events: visible }, event.sender, event.content)
        break
      case RECONFIRM:
        checkReview(room, history, event, scrubbed)
        break
      case 'm.room.redaction': {
        const target = history.find((e) => e.event_id === event.content.redacts)
        requireRoom(
          target &&
            target.state_key === undefined &&
            target.type !== 'm.room.redaction' &&
            (event.sender === room.creator || target.sender === event.sender),
        )
        if (soft) break
        target.content = {}
        target.unsigned = { redacted_because: target.unsigned?.redacted_because ?? event }
        break
      }
      default:
        throw invalid()
    }
  }
  link(room, pdu, event.event_id, soft)
  if (!soft) room.events.push(event)
}

// A co-resident may have installed the signed join before its own response
// arrived. The pending invitation must not mask a verified leave in sync.
function retireInvitation(data: State, pdu: Pdu) {
  const withdrawn = withdrawnJoin(data, pdu)
  if (withdrawn) data.invitations = data.invitations!.filter((entry) => entry !== withdrawn)
}

export function sharedRooms(
  server: string,
  storage: Storage,
  signer: Signer,
  peer: (name: string) => ReturnType<typeof connection>,
  active: (id: string) => Promise<boolean>,
  ready: () => Promise<void>,
  push?: PushHook,
  enabled = false,
) {
  const store = roomStore(server, storage)
  const own = { keyId: signer.keyId, publicKey: publicKey(signer) }
  const pin = (origin: string) => (origin === server ? own : peer(origin))
  const setup = roomSetup(server, signer, pin, active)

  const dynamic = enabled
    ? dynamicMembership(server, store, signer, peer, pin, setup, active, ready, applyBatch)
    : undefined

  function requireSender(
    room: Room | undefined,
    origin: string,
  ): asserts room is Room & { graph: NonNullable<Room['graph']> } {
    if (!room?.graph?.dynamic) return requirePartner(room, origin, server)
    // Permit in-flight events sent before a removal to reach event auth.
    // History reads still require a currently joined resident.
    requireRoom(
      dynamic &&
        (!room.graph.withdrawals || hasResident(room, server)) &&
        room.events.some(
          (e) =>
            e.type === member &&
            e.content.membership === 'join' &&
            userParts(e.state_key).server === origin,
        ),
    )
  }

  async function history(origin: string, roomId: string, kind: string, params: URLSearchParams) {
    const { data } = await store.read()
    const room = data.rooms.find((r) => r.id === roomId)
    requirePartner(room, origin, server)
    requireRoom(!room.graph.dynamic || dynamic)
    return historyResponse(room, server, kind, params)
  }

  async function applyBatch(data: State, position: number, events: Pdu[]) {
    let installed = 0
    const erased: { room: Room; redaction: string }[] = []
    const redactions = new Map(
      events.filter((p) => p.type === 'm.room.redaction').map((p) => [p.content.redacts, p]),
    )
    for (const pdu of events) {
      const room = data.rooms.find((r) => r.id === pdu.room_id)
      requireRoom(room?.graph)
      const event = clientEvent(pdu)
      if (room.graph.links[event.event_id]) continue
      const erasedBy = Object.keys(event.content).length
        ? undefined
        : redactions.get(event.event_id)
      if (erasedBy) erased.push({ room, redaction: eventId(erasedBy) })
      if (pdu.type === member) {
        requireRoom(dynamic)
        pin(userParts(pdu.state_key).server)
        // When replay reaches a cancelled join, validate its original
        // invitation normally. The join itself stays withdrawn until the kick.
        const withdrawals = room.graph.withdrawals
        const kick = withdrawals?.[event.event_id]
        if (withdrawals && kick && pdu.content.membership === 'join')
          for (const ref of pdu.auth_events)
            if (withdrawals[ref] && eventId(withdrawals[ref]) === eventId(kick))
              delete withdrawals[ref]
        applyMembership(room, pdu, server, true)
      } else {
        apply(room, pdu, event, erasedBy)
        if (room.graph.dynamic) refreshDestinations(room, server)
      }
      installed++
      if (room.graph.softFailed?.[event.event_id]) continue
      if (
        pdu.type === member &&
        pdu.content.membership === 'leave' &&
        membership(room, pdu.state_key!) === 'leave'
      )
        retireNotices(data, pdu)
      const { withdrawals } = room.graph
      if (withdrawals && pdu.type === member) {
        for (const ref of pdu.auth_events)
          if (withdrawals[ref] && eventId(withdrawals[ref]) === event.event_id)
            delete withdrawals[ref]
        if (!Object.keys(withdrawals).length) delete room.graph.withdrawals
      }
      retireInvitation(data, pdu)
      // A withdrawal already emitted its leave at the original position.
      // Backfill may install the same signed event later for a co-resident.
      if (event.type === member && event.content.membership === 'leave')
        data.positions[event.event_id] ??= position
      else data.positions[event.event_id] = position
      await recordNotices(data, event, server, push)
    }
    // A late redaction cannot authorize a placeholder whose omission
    // would otherwise hide an intact message from this replica.
    for (const { room, redaction } of erased) requireRoom(!room.graph!.softFailed?.[redaction])
    return installed
  }

  async function repair(roomId: string, destination: string) {
    await ready()
    const { data } = await store.read()
    const room = data.rooms.find((r) => r.id === roomId)
    requirePartner(room, destination, server)
    requireRoom(!room.graph.dynamic || dynamic)
    const events = await fetchHistory(
      roomId,
      peer(destination),
      pin,
      new Set(Object.keys(room.graph.links)),
    )
    if (!events.length) return 0
    let installed = 0
    await store.update(async (latest, position) => {
      requirePartner(
        latest.rooms.find((r) => r.id === roomId),
        destination,
        server,
      )
      installed = await applyBatch(latest, position, events)
      return installed > 0
    })
    return installed
  }

  // Fetch outside the CAS loop. Never trust a remote sender's signature as
  // a substitute for validating each predecessor against its causal state.
  async function predecessors(data: State, origin: string, events: Pdu[]) {
    const incoming = new Set(events.map(eventId))
    const gaps = new Map<string, Set<string>>()
    for (const pdu of events) {
      const room = data.rooms.find((r) => r.id === pdu.room_id)
      requireSender(room, origin)
      if (room.graph.links[eventId(pdu)]) continue
      for (const ref of pdu.prev_events) {
        if (room.graph.links[ref] || incoming.has(ref)) continue
        const missing = gaps.get(room.id) ?? new Set<string>()
        missing.add(ref)
        gaps.set(room.id, missing)
      }
    }
    const result: Pdu[] = []
    requireRoom(gaps.size <= 4)
    for (const [id, refs] of gaps) {
      const room = data.rooms.find((r) => r.id === id)!
      try {
        const known = new Set(Object.keys(room.graph!.links))
        const earlier = await fetchHistory(id, peer(origin), pin, known, [...refs])
        result.push(...earlier)
        const removed = new Set(
          [...earlier, ...events]
            .filter((e) => e.type === 'm.room.redaction')
            .map((e) => e.content.redacts),
        )
        // The proof for an erased parent can be behind this very transaction
        // in the sender's FIFO. Pull the remaining signed branches so both
        // the reference and its redaction can be authorized in one commit.
        if (
          earlier.some(
            (e) =>
              e.state_key === undefined &&
              Object.keys(e.content).length === 0 &&
              !removed.has(eventId(e)),
          )
        ) {
          for (const event of earlier) known.add(eventId(event))
          result.push(...(await fetchHistory(id, peer(origin), pin, known)))
        }
      } catch (error) {
        if (error instanceof BackfillDenied) return
        // Retain no partial changes or receipt. The original transaction can retry.
        requireRoom(false)
      }
    }
    return result
  }
  const api = {
    membership: dynamic?.api,
    repair,
    async create(creator: string, invitees: readonly string[]) {
      await ready()
      return setup.create(creator, invitees)
    },
    async join(state: readonly Pdu[], user: string) {
      await ready()
      return setup.join(state, user)
    },
    async install(state: readonly Pdu[]) {
      await ready()
      const room = await setup.approved(state)
      await store.update(async (data, position) => {
        const existing = data.rooms.find((r) => r.id === room.id)
        if (existing) {
          requireRoom(existing.graph?.base === room.graph!.base)
          return false
        }
        data.rooms.push(room)
        for (const event of room.events) data.positions[event.event_id] = position
        return true
      })
      return room.id
    },
  }
  function signEvent(room: Room, event: RoomEvent) {
    const graph = room.graph!
    requireRoom(!graph.dynamic || dynamic)
    const { sender, content, type, origin_server_ts } = event
    const pdu = signNext(room, { sender, content, type, origin_server_ts }, server, signer)
    if (
      Buffer.byteLength(
        JSON.stringify({ origin: server, origin_server_ts: Date.now(), pdus: [pdu], edus: [] }),
      ) > 65536
    )
      throw new MatrixError(413, 'M_TOO_LARGE', 'Room transaction exceeds 64 KiB')
    event.event_id = eventId(pdu)
    link(room, pdu, event.event_id)
    for (const destination of graph.destinations) {
      peer(destination)
      graph.pending.push({ destination, eventId: event.event_id, pdu })
    }
  }

  // Check the leased FIFO head, including work transferred before a kick.
  // A remaining joined account on that destination still needs the event.
  // Never suppress a signed revocation of a join or infer revocation from
  // transport failures, missing storage or an unverified roster.
  async function cancelledBy(destination: string, pdu: Pdu) {
    const { data } = await store.read(pdu.room_id)
    const room = data.rooms.find((r) => r.id === pdu.room_id)
    requireRoom(room?.graph)
    if (!room.graph.dynamic) return
    requireRoom(dynamic)
    if (room.graph.destinations.includes(destination)) return
    const departure = room.events.findLast(
      (e) =>
        e.type === member &&
        e.content.membership === 'leave' &&
        userParts(e.state_key).server === destination,
    )
    requireRoom(departure && room.graph.links[departure.event_id])
    if (
      pdu.type === member &&
      pdu.content.membership === 'leave' &&
      userParts(pdu.state_key).server === destination
    ) {
      // A decline only answers an invitation. Its own server already
      // signed it and may never receive the now-cancelled invitation.
      const decline =
        pdu.sender === pdu.state_key &&
        pdu.auth_events.some((ref) => {
          const grant = room.graph!.pdus?.[ref]
          return (
            grant?.type === member &&
            grant.state_key === pdu.state_key &&
            grant.content.membership === 'invite'
          )
        })
      if (!decline) return
    }
    return departure.event_id
  }

  // Copy before deleting. After a crash, the same (event, destination) gets
  // the same transaction ID. Competing drains cannot skip the queue head.
  async function transfer(destination: string, queue: ReturnType<typeof outbox>) {
    const { data } = await store.read()
    const batch = data.rooms
      .flatMap((r) => r.graph?.pending ?? [])
      .filter((tx) => tx.destination === destination)
      // Rooms can be installed in different orders. Preserve commit order so
      // two senders cannot each strand a prerequisite behind a dependent
      // event in another room when both queues reconnect to a third host.
      .sort((a, b) => data.positions[a.eventId] - data.positions[b.eventId])
      .slice(0, deliveryBatchSize)
    if (!batch.length) return
    const ids = new Set<string>()
    for (const tx of batch) {
      await queue.enqueueRoom(tx.eventId, tx.pdu)
      ids.add(tx.eventId)
    }
    await store.update(async (data) => {
      let changed = false
      for (const { graph } of data.rooms) {
        if (!graph) continue
        const before = graph.pending.length
        graph.pending = graph.pending.filter(
          (tx) => tx.destination !== destination || !ids.has(tx.eventId),
        )
        if (before !== graph.pending.length) changed = true
      }
      return changed
    })
  }

  async function receive(origin: string, txn: string, body: Content) {
    if (
      body.origin !== origin ||
      !Number.isSafeInteger(body.origin_server_ts) ||
      !Array.isArray(body.pdus) ||
      !body.pdus.length ||
      body.pdus.length > 50 ||
      (body.edus !== undefined && (!Array.isArray(body.edus) || body.edus.length))
    )
      throw invalid()
    const events = body.pdus.map((raw) => {
      if (!dynamic || raw?.type !== member) return verifyPdu(raw, origin, peer(origin))
      // A resident routes a joining server's member event to other residents.
      // Verify the actual author's signature as well as the signed transaction.
      const author = userParts(raw.sender).server
      const target = userParts(raw.state_key).server
      const cosigner =
        raw.content?.membership === 'invite' && target !== author
          ? { ...pin(target), serverName: target }
          : undefined
      return verifyPdu(raw, author, pin(author), cosigner)
    })
    const digest = (items: string[]) =>
      createHash('sha256').update(JSON.stringify(items)).digest('base64url')
    const receipt = digest([origin, txn])
    const fingerprint = digest(events.map(eventId))
    const { data: snapshot } = await store.read()
    const previous = snapshot.roomReceipts?.[receipt]
    const pending = dynamic && pendingWithdrawal(snapshot, origin, events)
    const gap = !previous && dynamic && !pending && gapWithdrawal(snapshot, server, origin, events)
    const earlier =
      previous || gap || (pending && !pending.resident)
        ? undefined
        : await predecessors(snapshot, origin, events)
    const batch = earlier && [...earlier, ...events].sort((a, b) => a.depth - b.depth)
    await store.update(async (data, position) => {
      const receipts = (data.roomReceipts ??= {})
      if (receipts[receipt]) {
        requireRoom(receipts[receipt] === fingerprint)
        return false
      }
      if (Object.keys(receipts).length >= 1024)
        throw new MatrixError(507, 'M_RESOURCE_LIMIT_EXCEEDED', 'Room receipt store is full')
      receipts[receipt] = fingerprint
      if (gap) {
        const current = gapWithdrawal(data, server, origin, events)
        requireRoom(current)
        const withdrawals = (current.graph.withdrawals ??= {})
        withdrawals[current.join] = events[0]
        retireInvitation(data, events[0])
        retireNotices(data, events[0])
        data.positions[eventId(events[0])] ??= position
        return true
      }
      if (!batch) {
        // Only the creator's exact, signed withdrawal can retire the pending
        // join when backfill is denied. Recheck against a competing join.
        const current = pending && pendingWithdrawal(data, origin, events)
        requireRoom(current && (pending.resident || !current.resident))
        data.invitations = data.invitations!.filter((entry) => entry !== current.pending)
        const id = events[0].room_id
        // A make_join response can already be in flight before any other
        // answer is saved. Keep the denial until verified history installs it.
        const withdrawals = current.graph
          ? (current.graph.withdrawals ??= {})
          : ((data.bootstrapWithdrawals ??= {})[id] ??= {})
        withdrawals[eventId(current.pending.invite)] = withdrawals[current.join] = events[0]
        data.positions[eventId(events[0])] ??= position
        return true
      }
      for (const pdu of events)
        requireSender(
          data.rooms.find((r) => r.id === pdu.room_id),
          origin,
        )
      await applyBatch(data, position, batch)
      return true
    })
    return { pdus: Object.fromEntries(events.map((pdu) => [eventId(pdu), {}])) }
  }
  async function pending() {
    return (await store.pending()).map((tx) => roomTransactionId(tx.destination, tx.eventId))
  }
  return { api, signEvent, receive, transfer, pending, history, dynamic, cancelledBy }
}
