import { roomSetup } from '../dist/federation/room-graph.js'
import { membershipPath } from '../dist/federation/membership.js'
import { publicKey } from '../dist/federation/signing.js'
import { roomStore } from '../dist/room-store.js'
import { payload } from '../dist/request.js'

// Reserve an actual signed room ID before exchanging pins, without inventing
// a peer or publishing an abandoned room into the user's joined rooms.
export async function prepareRoom(serverName, signer, userId) {
  const own = { keyId: signer.keyId, publicKey: publicKey(signer) }
  const setup = roomSetup(
    serverName,
    signer,
    (origin) => {
      if (origin !== serverName) throw new Error('Unexpected remote room state')
      return own
    },
    async (id) => '@' + id + ':' + serverName === userId,
  )
  return setup.createDynamic(userId)
}

export async function publishRoom(storage, room) {
  await roomStore(storage.serverName, storage).update(async (data, position) => {
    if (data.rooms.some((r) => r.id === room.id)) throw new Error('Room ID already used')
    data.rooms.push(room)
    for (const event of room.events) data.positions[event.event_id] = position
    return true
  })
}

// Peer trust is narrower than the library's normal server-wide peer pin.
// Matrix still verifies signatures, membership and causal authorization.
export async function permitted(request, link) {
  const { pathname } = new URL(request.url)
  const { roomId, local, remote, role } = link
  const change = membershipPath(request.method, pathname)
  if (change) {
    if (change.id !== roomId) return false
    if (change.action === 'invite') {
      if (role !== 'guest' || link.joined) return false
      const { event } = await payload(request.clone())
      return event?.sender === remote.userId && event?.state_key === local.userId
    }
    if (role !== 'host') return false
    if (request.method === 'GET') return change.ref === remote.userId
    const event = await payload(request.clone())
    return event.sender === remote.userId && event.state_key === remote.userId
  }
  if (request.method === 'GET') {
    // Backfill and timestamp requests are additionally fenced by allowHistory.
    return (
      pathname === '/_matrix/key/v2/server' ||
      /^\/_matrix\/federation\/v1\/(version$|backfill\/|timestamp_to_event\/)/.test(pathname)
    )
  }
  if (request.method !== 'PUT' || !pathname.startsWith('/_matrix/federation/v1/send/')) return false
  const { pdus } = await payload(request.clone())
  return (
    Array.isArray(pdus) &&
    pdus.length > 0 &&
    pdus.every(
      (pdu) =>
        pdu?.room_id === roomId &&
        (pdu.sender === remote.userId || pdu.sender === local.userId) &&
        (pdu.type !== 'm.room.member' ||
          pdu.state_key === remote.userId ||
          pdu.state_key === local.userId),
    )
  )
}
