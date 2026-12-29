import { membership } from '../dist/rooms.js'
import { UserError } from './profile.mjs'
import { permitted, roomRequest } from './peer-room.mjs'
import { isRoster, serveRoster } from './roster.mjs'

export function retired({ serverName, key, userId, name }) {
  return { serverName, key, userId, name, retired: true }
}

// All room handlers share one listener, signing identity, SQLite store and
// per-destination outbox. A room handler can only resolve its own signers,
// even while replaying history relayed by another member.
export async function peerNetwork({
  serverName,
  signer,
  storage,
  codes,
  makeServer,
  links,
  store,
  restoring,
}) {
  const rooms = new Map()
  const peers = new Map()
  const routes = new Map()
  const own = new Set()
  const unavailable = new Set()
  const live = (link) =>
    codes.match(link.local) &&
    !store.revoked(link.remote.serverName) &&
    (link.trusted || link.expires > Date.now())
  const conflict = () =>
    new UserError('Conflicting peer identity or address. Verify the server before reconnecting.')
  const pin = (actor) => {
    const { serverName: name, key } = actor
    const prior = peers.get(name)
    if (name === serverName || (prior && prior.publicKey !== key)) throw conflict()
    if (!actor.retired && !store.revoked(name)) {
      const current = routes.get(name)
      if (
        current &&
        (current.endpoint !== actor.endpoint || current.certificate !== actor.certificate)
      )
        throw conflict()
      if (current) return prior
      try {
        const peer = codes.pin(actor)
        routes.set(name, actor)
        peers.set(name, peer)
        return peer
      } catch {
        // Retain previous signatures but never dial an expired endpoint.
        unavailable.add(name)
      }
    }
    const historical = { serverName: name, keyId: signer.keyId, publicKey: key, verifyOnly: true }
    if (!prior) peers.set(name, historical)
    return historical
  }
  for (const link of links) {
    let room = rooms.get(link.roomId)
    if (!room) {
      room = { links: [], actors: new Map(), pins: new Map() }
      rooms.set(link.roomId, room)
    }
    room.links.push(link)
    room.actors.set(link.local.userId, link.local)
    own.add(link.local.key)
    for (const actor of [link.remote, ...(link.contacts ?? [])]) {
      if (own.has(actor.key)) throw conflict()
      const current = room.actors.get(actor.userId)
      if (!current || !actor.retired) room.actors.set(actor.userId, actor)
      const peer = pin(actor)
      if (!peer.verifyOnly || !room.pins.has(actor.serverName))
        room.pins.set(actor.serverName, peer)
    }
  }
  const make = (pins, allowHistory) =>
    makeServer({
      signer,
      peers: [...pins.values()],
      rooms: true,
      dynamicMembership: true,
      requireExistingIdentity: restoring,
      allowHistory,
    })
  const server = make(peers, () => false)
  await server.federation.ready()
  for (const [id, room] of rooms) {
    room.online = (name) => {
      const pin = room.pins.get(name)
      if (!pin || pin.verifyOnly || store.paused(name) || store.revoked(name)) return false
      return room.links.some(
        (link) =>
          live(link) &&
          (link.remote.serverName === name ||
            (link.introductions &&
              link.joined &&
              !link.removed &&
              link.contacts?.some((a) => !a.retired && a.serverName === name))),
      )
    }
    room.server = make(room.pins, (roomId, origin) => roomId === id && room.online(origin))
    await room.server.federation.ready()
  }
  const online = (name) => [...rooms.values()].some((room) => room.online(name))

  async function roster(id, origin) {
    const scope = rooms.get(id)
    if (!scope?.online(origin)) return
    const room = await storage.readRoom(id)
    if (!room) return
    const hosts = scope.links.filter(
      (link) =>
        link.role === 'host' &&
        link.introductions &&
        link.local.userId === room.creator &&
        (link.trusted || link.joined),
    )
    const included = (link) => ['join', 'invite'].includes(membership(room, link.remote.userId))
    if (!hosts.some((link) => link.remote.serverName === origin && included(link))) return
    return hosts
      .filter((link) => link.remote.serverName !== origin)
      .map((link) =>
        included(link) && !store.revoked(link.remote.serverName)
          ? link.remote
          : retired(link.remote),
      )
  }

  return {
    server,
    rooms,
    routes,
    unavailable,
    online,
    canRetryInvite(link) {
      const name = link.remote.serverName
      return (
        link.role === 'host' &&
        link.inviting &&
        codes.match(link.local) &&
        routes.has(name) &&
        !store.paused(name) &&
        !store.revoked(name)
      )
    },
    async handle(request, isCurrent) {
      const deny = () => new Response(null, { status: 404 })
      const path = new URL(request.url).pathname
      if (isRoster(path))
        return serveRoster(request, {
          serverName,
          signer,
          lookup: (name) => online(name) && routes.get(name),
          roster,
        })
      if (path === '/_matrix/key/v2/server' || path === '/_matrix/federation/v1/version') {
        if (![...routes.keys()].some(online)) return deny()
        return server.handle(request)
      }
      const op = await roomRequest(request)
      // The body may have stalled while a roster replacement retired its sender.
      if (!isCurrent()) return deny()
      const scope = rooms.get(op?.roomId)
      if (
        !scope ||
        ![...scope.pins.keys()].some(scope.online) ||
        !permitted(op, scope.links, scope.actors, scope.online)
      )
        return deny()
      return scope.server.handle(request)
    },
  }
}
