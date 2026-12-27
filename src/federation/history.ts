import { MatrixError } from '../errors.js'
import type { Room } from '../model.js'
import { membership } from '../rooms.js'
import { userParts } from './devices.js'
import { eventId, verifyPdu, type Pdu } from './pdu.js'
import { requireRoom } from './room-graph.js'
import type { connection } from './transport.js'

const root = '/_matrix/federation/v1/'
const headsKey = 'org.mieweb.forward_extremities'
const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^\$[A-Za-z0-9_-]{43}$/.test(id)
const invalid = () => new MatrixError(400, 'M_INVALID_PARAM', 'Invalid history request')
const missing = () => new MatrixError(404, 'M_NOT_FOUND', 'History unavailable')
type Pin = { keyId: string; publicKey: string }

export function requirePartner(
  room: Room | undefined,
  origin: string,
): asserts room is Room & { graph: NonNullable<Room['graph']> } {
  requireRoom(
    room?.graph?.destinations.includes(origin) &&
      room.events.some(
        (e) =>
          e.type === 'm.room.member' &&
          e.state_key &&
          userParts(e.state_key).server === origin &&
          membership(room, e.state_key) === 'join',
      ),
  )
}

export function historyPath(method: string, pathname: string) {
  if (method !== 'GET') return
  const match = /^\/_matrix\/federation\/v1\/(backfill|timestamp_to_event)\/([^/]+)$/.exec(pathname)
  if (!match) return
  try {
    return { kind: match[1], roomId: decodeURIComponent(match[2]) }
  } catch {
    throw invalid()
  }
}

function integer(params: URLSearchParams, name: string) {
  const value = params.get(name)
  if (
    params.getAll(name).length !== 1 ||
    !value ||
    !/^(0|[1-9]\d*)$/.test(value) ||
    !Number.isSafeInteger(Number(value))
  )
    throw invalid()
  return Number(value)
}

export function historyResponse(room: Room, server: string, kind: string, params: URLSearchParams) {
  const graph = room.graph!
  if (kind === 'timestamp_to_event') {
    const ts = integer(params, 'ts')
    const dir = params.get('dir')
    if (params.getAll('dir').length !== 1 || (dir !== 'b' && dir !== 'f')) throw invalid()
    const direction = dir === 'b' ? -1 : 1
    const closest = room.events
      .filter((e) => direction * (e.origin_server_ts - ts) >= 0)
      .sort(
        (a, b) =>
          direction * (a.origin_server_ts - b.origin_server_ts) ||
          (a.event_id < b.event_id ? -1 : 1),
      )[0]
    if (!closest) throw missing()
    // The closest timestamp alone can miss a parallel branch or a slow clock.
    return {
      event_id: closest.event_id,
      origin_server_ts: closest.origin_server_ts,
      [headsKey]: graph.heads,
    }
  }
  const limit = integer(params, 'limit')
  const ids = params.getAll('v')
  if (!limit || !ids.length || ids.length > 20 || !ids.every(validId)) throw invalid()
  const seen = new Set<string>()
  const pdus: Pdu[] = []
  const required = new Set<string>()
  let bytes = 0
  // Include the requested extremities. Never fall through to another room,
  // and never reconstruct an old signature from a client event.
  for (const id of ids) {
    if (seen.has(id)) continue
    // Only disclose a soft-failed event as a necessary predecessor of an
    // authorized event. It is not a valid backfill starting point.
    if (graph.softFailed?.[id] && !required.has(id)) continue
    seen.add(id)
    const event = graph.pdus?.[id]
    if (!event) continue
    bytes += Buffer.byteLength(JSON.stringify(event)) + 1
    if (bytes > 1024 * 1024 - 1024) break
    pdus.push(event)
    if (pdus.length >= Math.min(limit, 100)) break
    for (const ref of event.prev_events) required.add(ref)
    ids.push(...event.prev_events)
  }
  if (!pdus.length) throw missing()
  return { origin: server, origin_server_ts: Date.now(), pdus }
}

function verifyHistory(value: Pdu, pin: (server: string) => Pin) {
  const author = userParts(value?.sender).server
  const target =
    value.type === 'm.room.member' && value.content?.membership === 'invite'
      ? userParts(value.state_key).server
      : undefined
  const cosigner =
    target && target !== author && value.signatures?.[target]
      ? { ...pin(target), serverName: target }
      : undefined
  return verifyPdu(value, author, pin(author), cosigner, true)
}

// A peer can relay another server's events. Authenticate every original
// author and use only events reachable from the requested predecessor IDs.
export async function fetchHistory(
  roomId: string,
  peer: ReturnType<typeof connection>,
  pin: (server: string) => Pin,
  known: ReadonlySet<string>,
  heads?: string[],
): Promise<Pdu[]> {
  const id = encodeURIComponent(roomId)
  if (!heads) {
    const latest = await peer.signed(
      root + 'timestamp_to_event/' + id + '?ts=8640000000000000&dir=b',
    )
    const refs = latest[headsKey] ?? [latest.event_id]
    requireRoom(Array.isArray(refs) && refs.length > 0 && refs.length <= 20 && refs.every(validId))
    heads = refs
  }
  const pending = new Set(heads.filter((ref) => !known.has(ref)))
  const result = new Map<string, Pdu>()
  let bytes = 0
  for (let page = 0; pending.size; page++) {
    requireRoom(page < 64)
    const query = new URLSearchParams({ limit: '100' })
    for (const ref of [...pending].slice(0, 20)) {
      requireRoom(validId(ref))
      query.append('v', ref)
    }
    const reply = await peer.signed(root + 'backfill/' + id + '?' + query)
    requireRoom(Array.isArray(reply.pdus) && reply.pdus.length <= 100)
    bytes += Buffer.byteLength(JSON.stringify(reply.pdus))
    requireRoom(bytes <= 8 * 1024 * 1024)
    const candidates = new Map<string, Pdu>()
    for (const raw of reply.pdus) {
      const pdu = verifyHistory(raw, pin)
      requireRoom(pdu.room_id === roomId)
      candidates.set(eventId(pdu), pdu)
    }
    const before = result.size
    // Set iteration also visits newly added parents, even on reordered pages.
    for (const ref of pending) {
      const pdu = candidates.get(ref)
      if (!pdu) continue
      pending.delete(ref)
      result.set(ref, pdu)
      for (const parent of pdu.prev_events)
        if (!known.has(parent) && !result.has(parent)) pending.add(parent)
    }
    requireRoom(result.size > before && result.size <= 2048)
  }
  // The room verifier will independently check every depth and auth edge.
  return [...result.values()].sort((a, b) => a.depth - b.depth)
}
