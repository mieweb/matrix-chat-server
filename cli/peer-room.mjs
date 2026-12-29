import { roomSetup } from '../dist/federation/room-graph.js'
import { historyPath } from '../dist/federation/history.js'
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

// Select the room's verification keys before asking Matrix to authenticate
// the request. Never let a transaction mix rooms or use another room's pins.
export async function roomRequest(request) {
  const { pathname } = new URL(request.url)
  const change = membershipPath(request.method, pathname)
  if (change) {
    const body = request.method === 'PUT' ? await payload(request.clone()) : undefined
    return { roomId: change.id, change, body }
  }
  const history = historyPath(request.method, pathname)
  if (history) return { roomId: history.roomId, history: true }
  if (request.method !== 'PUT' || !pathname.startsWith('/_matrix/federation/v1/send/')) return
  const body = await payload(request.clone())
  if (!Array.isArray(body.pdus) || !body.pdus.length) return
  return { roomId: body.pdus[0]?.room_id, body }
}

export function permitted({ roomId, change, history, body }, links, actors, online) {
  if (history) return true // The Matrix handler checks allowHistory with the authenticated origin.
  if (change) {
    return links.some(({ role, local, remote, joined }) => {
      if (!online(remote.serverName)) return false
      if (change.action === 'invite')
        return (
          role === 'guest' &&
          !joined &&
          body.event?.sender === remote.userId &&
          body.event?.state_key === local.userId
        )
      if (role !== 'host') return false
      return body
        ? body.sender === remote.userId && body.state_key === remote.userId
        : change.ref === remote.userId
    })
  }
  // Matrix binds body.origin to the signed request, verifies the author of
  // each event and checks both causal and current membership.
  return (
    online(body.origin) &&
    body.pdus.every(
      (pdu) =>
        pdu?.room_id === roomId &&
        actors.has(pdu.sender) &&
        (pdu.type !== 'm.room.member' || actors.has(pdu.state_key)),
    )
  )
}
