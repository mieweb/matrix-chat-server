import { createHash } from 'node:crypto'
import type { Content, Room, RoomEvent } from '../model.js'
import { MatrixError } from '../errors.js'
import { checkMessage } from '../rooms.js'
import { RECONFIRM, validReconfirmation } from '../revisions.js'
import { recordNotices, type PushHook } from '../notifications.js'
import { roomStore } from '../room-store.js'
import type { Storage } from '../storage.js'
import { roomTransactionId, type outbox } from './outbox.js'
import { publicKey, type Signer } from './signing.js'
import { clientEvent, eventId, verifyPdu, type Pdu } from './pdu.js'
import { causalHistory, link, requireRoom, roomSetup, signNext } from './room-graph.js'
import type { connection } from './transport.js'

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

function apply(room: Room, pdu: Pdu, event: RoomEvent) {
  const history = causalHistory(room, pdu)
  const removed = new Set(
    history.filter((e) => e.type === 'm.room.redaction').map((e) => e.content.redacts),
  )
  const scrubbed = new Set(
    history
      .filter((e) => e.unsigned?.redacted_because && !removed.has(e.event_id))
      .map((e) => e.event_id),
  )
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
      target.content = {}
      target.unsigned = { redacted_because: target.unsigned?.redacted_because ?? event }
      break
    }
    default:
      throw invalid()
  }
  link(room, pdu, event.event_id)
  room.events.push(event)
}

export function sharedRooms(
  server: string,
  storage: Storage,
  signer: Signer,
  peer: (name: string) => ReturnType<typeof connection>,
  active: (id: string) => Promise<boolean>,
  ready: () => Promise<void>,
  push?: PushHook,
) {
  const store = roomStore(server, storage)
  const own = { keyId: signer.keyId, publicKey: publicKey(signer) }
  const setup = roomSetup(
    server,
    signer,
    (origin) => (origin === server ? own : peer(origin)),
    active,
  )
  const api = {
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
      .slice(0, 50)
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
    const events = body.pdus.map((raw) => verifyPdu(raw, origin, peer(origin)))
    const digest = (items: string[]) =>
      createHash('sha256').update(JSON.stringify(items)).digest('base64url')
    const receipt = digest([origin, txn])
    const fingerprint = digest(events.map(eventId))
    await store.update(async (data, position) => {
      const receipts = (data.roomReceipts ??= {})
      if (receipts[receipt]) {
        requireRoom(receipts[receipt] === fingerprint)
        return false
      }
      if (Object.keys(receipts).length >= 1024)
        throw new MatrixError(507, 'M_RESOURCE_LIMIT_EXCEEDED', 'Room receipt store is full')
      receipts[receipt] = fingerprint
      for (const pdu of events) {
        const room = data.rooms.find((r) => r.id === pdu.room_id)
        requireRoom(room && room.graph && room.graph.destinations.includes(origin))
        const event = clientEvent(pdu)
        if (room.graph.links[event.event_id]) continue
        apply(room, pdu, event)
        data.positions[event.event_id] = position
        await recordNotices(data, event, server, push)
      }
      return true
    })
    return { pdus: Object.fromEntries(events.map((pdu) => [eventId(pdu), {}])) }
  }
  async function pending() {
    const { data } = await store.read()
    return data.rooms.flatMap((room) =>
      (room.graph?.pending ?? []).map((tx) => roomTransactionId(tx.destination, tx.eventId)),
    )
  }
  return { api, signEvent, receive, transfer, pending }
}
