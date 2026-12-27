import { UserError } from './profile.mjs'
import { membership } from '../dist/rooms.js'
import { roomStore } from '../dist/room-store.js'
import { pairingCodes } from './peer-code.mjs'
import { prepareRoom, publishRoom, permitted } from './peer-room.mjs'

const requirePair = (ok, message = 'Unexpected pairing step. Check status first.') => {
  if (!ok) throw new UserError(message)
}

function records(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS launcher_pair (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT);
    CREATE TABLE IF NOT EXISTS launcher_seen (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS launcher_revoked (server TEXT PRIMARY KEY);
  `)
  return {
    read: () =>
      JSON.parse(db.prepare('SELECT data FROM launcher_pair WHERE id=1').get()?.data ?? 'null'),
    save: (link) =>
      db.prepare('INSERT OR REPLACE INTO launcher_pair VALUES (1,?)').run(JSON.stringify(link)),
    consume({ nonce, expires }) {
      db.prepare('DELETE FROM launcher_seen WHERE expires<=?').run(Date.now())
      requirePair(
        db.prepare('INSERT OR IGNORE INTO launcher_seen VALUES (?,?)').run(nonce, expires).changes,
        'This pairing offer was already used',
      )
    },
    revoked: (name) => !!db.prepare('SELECT 1 FROM launcher_revoked WHERE server=?').get(name),
    revoke: (name) => db.prepare('INSERT OR IGNORE INTO launcher_revoked VALUES (?)').run(name),
  }
}

// One supervised peer per profile. The owner's command channel never appears on
// the peer listener. Unapproved codes exist only in memory and expire on restart.
export async function createPairing({
  db,
  storage,
  serverName,
  signingKey,
  endpoint,
  tlsCert,
  makeServer,
  onRoom,
  autoRetry = true,
}) {
  const signer = { keyId: 'ed25519:chat', privateKey: signingKey }
  const codes = pairingCodes({ serverName, endpoint, tlsCert, signer })
  const store = records(db)
  const localOnly = makeServer(false)
  let server = localOnly
  let link = store.read()
  let draft,
    stopped = false,
    blocked = false,
    registered = false,
    nextRepair = 0,
    renew = false
  if (link && store.revoked(link.remote.serverName)) link = null

  function canUse() {
    return link && codes.match(link.local) && (link.trusted || link.expires > Date.now())
  }
  function exposed() {
    return !stopped && canUse() && !link.paused && server !== localOnly
  }
  function checkParticipants(role, own, peer, roomId) {
    requirePair(
      !store.revoked(peer.serverName),
      'This peer was revoked. Use a fresh profile for a new trust relationship.',
    )
    if (!link) return
    const same = (a, b) => a.userId === b.userId && a.key === b.key
    requirePair(
      link.role === role &&
        same(link.local, own) &&
        same(link.remote, peer) &&
        link.roomId === roomId,
      'Only the original two participants may update the address for this room',
    )
  }
  async function federated(candidate, restoring) {
    const peer = codes.pin(candidate.remote)
    const chat = makeServer({
      signer,
      peers: [peer],
      rooms: true,
      dynamicMembership: true,
      requireExistingIdentity: restoring,
      allowHistory: (roomId, origin) =>
        exposed() &&
        link === candidate &&
        roomId === candidate.roomId &&
        origin === peer.serverName,
    })
    await chat.federation.ready()
    return chat
  }
  if (canUse()) {
    try {
      codes.pin(link.remote)
    } catch {
      // A peer replacing an expired leaf must be able to re-pair. Do not
      // contact its old address, and never waive certificate validation.
      renew = true
    }
    if (!renew) server = await federated(link, true)
  }

  function changed(fields) {
    Object.assign(link, fields)
    store.save(link)
  }
  function currentState() {
    if (renew || !codes.match(link.local)) return 'address-changed'
    if (!canUse()) return 'expired'
    if (link.paused) return 'paused'
    if (blocked) return 'blocked'
    if (link.removed) return 'removed'
    return link.joined ? 'linked' : 'waiting'
  }
  async function report() {
    if (draft) {
      const { role, offer, answer } = draft
      const peer = role === 'host' ? answer?.actor : offer.actor
      return {
        state: answer ? 'confirm' : 'offering',
        role,
        roomId: offer.roomId,
        expires: offer.expires,
        ...(peer && {
          peer: peer.serverName,
          endpoint: peer.endpoint,
          member: peer.userId,
          peerFingerprint: codes.peerFingerprint(peer),
          fingerprint: codes.fingerprint(offer, answer),
        }),
      }
    }
    if (!link) return { state: 'disabled' }
    const { role, roomId, remote, fingerprint } = link
    return {
      state: currentState(),
      role,
      roomId,
      peer: remote.serverName,
      endpoint: remote.endpoint,
      member: remote.userId,
      peerFingerprint: codes.peerFingerprint(remote),
      fingerprint,
      pending: await server.federation?.pending(),
    }
  }

  // Each side must approve the same transcript. No remote request, registration
  // or delegated room access is made when a code is simply pasted.
  async function propose(action, { userId, code, name }) {
    requirePair(!draft)
    const own = codes.local(userId, name)
    if (action === 'pair') {
      requirePair(!link || (link.role === 'host' && link.local.userId === userId))
      const room = link ? undefined : await prepareRoom(serverName, signer, userId)
      const packet = codes.offer(own, link?.roomId ?? room.id)
      draft = { role: 'host', offer: packet.body, room }
      return { ...(await report()), code: packet.code }
    }
    const packet = codes.answer(own, code)
    checkParticipants('guest', own, packet.offer.actor, packet.offer.roomId)
    store.consume(packet.offer)
    draft = { role: 'guest', offer: packet.offer, answer: packet.body }
    return { ...(await report()), code: packet.code }
  }

  async function approve({ fingerprint, userId }) {
    requirePair(draft?.answer && draft.offer.expires > Date.now())
    const { offer, answer, role, room } = draft
    requirePair(
      fingerprint === codes.fingerprint(offer, answer),
      'Compare the complete fingerprint on both devices before approving',
    )
    const local = role === 'host' ? offer.actor : answer.actor
    const remote = role === 'host' ? answer.actor : offer.actor
    requirePair(userId === local.userId, 'Approve from the same account used to start pairing.')
    const { roomId, expires } = offer
    checkParticipants(role, local, remote, roomId)
    const candidate = {
      role,
      local,
      remote,
      roomId,
      expires,
      fingerprint,
      joined: !!link?.joined,
      trusted: !!link?.trusted,
      removed: !!link?.removed,
    }
    const next = await federated(candidate, !!link)
    if (room) await publishRoom(storage, room)
    store.save(candidate)
    link = candidate
    server = next
    draft = undefined
    blocked = registered = renew = false
    nextRepair = 0
  }

  async function synchronize(repair = false) {
    if (!exposed()) return
    const { role, roomId, local, remote } = link
    const api = server.federation
    const members = api.rooms.membership
    const destination = remote.serverName
    let room = await storage.readRoom(roomId)
    const state = (actor) => room && membership(room, actor.userId)
    if (!link.joined) {
      if (role === 'host' && !state(remote)) {
        await members.invite(roomId, local.userId, remote.userId)
        changed({ trusted: true })
        return
      }
      if (role === 'guest' && !room) {
        const invites = await members.invites(local.userId)
        const invited = invites.some((i) => i.room_id === roomId && i.sender === remote.userId)
        if (!invited) {
          if (link.trusted && !link.removed) changed({ removed: true })
          return
        }
        if (!link.trusted) changed({ trusted: true })
        await members.join(roomId, local.userId)
        room = await storage.readRoom(roomId)
      }
      if (state(local) !== 'join' || state(remote) !== 'join') return
      changed({ joined: true, trusted: true })
    }
    if (state(local) !== 'join' || state(remote) !== 'join') {
      if (!link.removed) changed({ removed: true })
    } else if (!registered) {
      await onRoom({
        id: roomId,
        name: 'Shared · ' + roomId.slice(1, 9),
        userId: local.userId,
        peerId: remote.userId,
        peerName: remote.name,
      })
      registered = true
    }
    if (await api.pending()) await api.flush(destination)
    // A restored replica may have no pending deliveries. Check history at
    // startup, periodically, and on an explicit operator retry.
    if (!link.removed && (repair || Date.now() >= nextRepair)) {
      await api.rooms.repair(roomId, destination)
      nextRepair = Date.now() + 60_000
    }
  }

  async function deliver(repair) {
    try {
      await synchronize(repair)
      blocked = false
    } catch {
      // Do not log credentials, transport errors or remote response bodies.
      // The durable native queues and signed join decision are safe to retry.
      blocked = true
    }
  }

  async function command(action, options) {
    requirePair(!stopped)
    if (draft && draft.offer.expires <= Date.now()) draft = undefined
    // An unanswered approval must not strand this profile forever. A saved
    // Matrix invitation or membership survives interruption and is never
    // silently discarded to open a new relationship.
    if (link && !link.trusted && !link.joined && link.expires <= Date.now()) {
      const room = await storage.readRoom(link.roomId)
      const invited = room && membership(room, link.remote.userId)
      const received = (await roomStore(serverName, storage).read()).data.invitations?.some(
        (i) => i.invite.room_id === link.roomId && i.invite.state_key === link.local.userId,
      )
      if (!invited && !received) {
        store.save(null)
        link = undefined
        server = localOnly
      }
    }
    switch (action) {
      case 'pair':
      case 'connect':
        return propose(action, options)
      case 'accept': {
        requirePair(draft?.role === 'host' && !draft.answer)
        const answer = codes.accept(draft.offer, options.code)
        checkParticipants('host', draft.offer.actor, answer.actor, draft.offer.roomId)
        draft.answer = answer
        break
      }
      case 'approve':
        await approve(options)
        await deliver(false)
        break
      case 'decline':
        requirePair(draft)
        draft = undefined
        break
      case 'disconnect':
        requirePair(link)
        store.revoke(link.remote.serverName)
        store.save(null)
        link = draft = undefined
        server = localOnly
        break
      case 'pause':
      case 'resume':
        requirePair(canUse() && !renew && !draft)
        changed({ paused: action === 'pause' })
        if (!link.paused) await deliver(true)
        break
      case 'remove':
        requirePair(
          link?.role === 'host' &&
            options.userId === link.local.userId &&
            link.joined &&
            !link.removed &&
            canUse() &&
            !renew,
        )
        await server.federation.rooms.membership.kick(
          link.roomId,
          link.local.userId,
          link.remote.userId,
        )
        await deliver(false)
        break
      case 'retry':
        requirePair(exposed())
        await deliver(true)
        break
      case 'status':
        break
      default:
        throw new UserError('Unknown pairing command')
    }
    return report()
  }

  // Serialize owner actions with delivery. Never hold this queue while serving
  // a signed peer request, which may be required by a simultaneous local flush.
  let idle = Promise.resolve()
  function serial(work) {
    const result = idle.then(work)
    idle = result.catch(() => {})
    return result
  }
  let timer
  function tick() {
    if (stopped) return
    timer = setTimeout(() => serial(() => deliver(false)).then(tick), blocked ? 5000 : 1500)
    timer.unref()
  }
  if (autoRetry) tick()
  return {
    get server() {
      return canUse() ? server : localOnly
    },
    command: (action, options = {}) => serial(() => command(action, options)),
    async handle(request) {
      const denied = () => new Response(null, { status: 404 })
      if (!exposed() || new URL(request.url).origin !== endpoint) return denied()
      const current = link
      try {
        if (!(await permitted(request, current)) || !exposed() || current !== link) return denied()
        return await server.handle(request)
      } catch {
        return denied()
      }
    },
    async close() {
      stopped = true
      clearTimeout(timer)
      await idle
    },
  }
}
