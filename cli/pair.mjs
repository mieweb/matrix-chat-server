import { answerPath, receiveAnswer, sendAnswer } from './invitation.mjs'
import { label, UserError } from './profile.mjs'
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
  // Sign room events locally even while waiting for the first peer.
  const localOnly = makeServer({ signer, peers: [], rooms: true, dynamicMembership: true })
  let server = localOnly
  let link = store.read()
  let draft,
    stopped = false,
    blocked = false,
    registered = false,
    nextRepair = 0,
    renew = false
  if (link && store.revoked(link.remote.serverName)) link = null

  // A crash or the next delivery tick can fall between the countersigned
  // Matrix invite committing and the launcher recording that both approved.
  // Only that exact exchange survives expiry of the original pairing code.
  async function resolveExpiry() {
    if (!link || link.trusted || link.joined || link.expires > Date.now()) return
    const { roomId, role, local, remote } = link
    const { data } = await roomStore(serverName, storage).read(roomId)
    const room = data.rooms.find((r) => r.id === roomId)
    const approved =
      role === 'host'
        ? room?.graph?.dynamic &&
          room.creator === local.userId &&
          ['invite', 'join'].includes(membership(room, remote.userId))
        : data.invitations?.some(
            ({ invite }) =>
              invite.room_id === roomId &&
              invite.sender === remote.userId &&
              invite.state_key === local.userId,
          )
    if (approved) return changed({ trusted: true })
    store.save(null)
    link = undefined
    server = localOnly
  }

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
  await resolveExpiry()
  if (link && codes.match(link.local)) {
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
        invitation: offer.nonce,
        role,
        roomId: offer.roomId,
        roomName: offer.roomName,
        expires: offer.expires,
        ...(peer && {
          peer: peer.serverName,
          peerName: peer.name,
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
      roomName: link.roomName,
      peer: remote.serverName,
      endpoint: remote.endpoint,
      member: remote.userId,
      peerFingerprint: codes.peerFingerprint(remote),
      fingerprint,
      pending: await server.federation?.pending(),
    }
  }

  // Only this explicit operation can create a shareable room. Never change
  // m.federate on a local room or copy its messages into a new history.
  async function inviteRoom(userId, name) {
    requirePair(!link, 'This profile already has a peer. Use status or a separate --data-dir.')
    requirePair(
      !db.prepare('SELECT 1 FROM local_rooms WHERE name=?').get(name),
      'That room is private. Choose a different --room for shared messages.',
    )
    const existing = db
      .prepare('SELECT id, peer FROM shared_rooms WHERE participant=? AND name=?')
      .get(userId, name)
    if (existing) {
      requirePair(!existing.peer, 'This room already has a peer. Choose a different --room.')
      const room = await storage.readRoom(existing.id)
      requirePair(
        room?.graph?.dynamic && room.creator === userId && !room.graph.destinations.length,
      )
      return existing
    }
    const id = await localOnly.federation.rooms.membership.create(userId)
    await onRoom({ id, name, userId, peerId: null, peerName: null })
    return { id }
  }

  // Each side must approve the same transcript. No remote request, registration
  // or delegated room access is made when a code is simply pasted.
  async function propose(action, { userId, code, name, roomName }) {
    requirePair(!draft)
    const own = codes.local(userId, name)
    if (action === 'invite') {
      const shared = label(roomName ?? 'Shared', 'shared room name')
      const { id } = await inviteRoom(userId, shared)
      const packet = codes.offer(own, id, shared)
      draft = { role: 'host', offer: packet.body }
      return { ...(await report()), code: packet.code }
    }
    if (action === 'pair') {
      requirePair(!link || (link.role === 'host' && link.local.userId === userId))
      const room = link ? undefined : await prepareRoom(serverName, signer, userId)
      const packet = codes.offer(own, link?.roomId ?? room.id, link?.roomName)
      draft = { role: 'host', offer: packet.body, room }
      return { ...(await report()), code: packet.code }
    }
    const packet = codes.answer(own, code)
    if (action === 'join')
      requirePair(
        packet.offer.roomName && !link,
        'Use an mxchat invite invitation and a profile without an active peer.',
      )
    checkParticipants('guest', own, packet.offer.actor, packet.offer.roomId)
    store.consume(packet.offer)
    draft = {
      role: 'guest',
      offer: packet.offer,
      answer: packet.body,
      response: action === 'join' ? packet.code : undefined,
    }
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
      roomName: offer.roomName,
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
    await resolveExpiry()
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
        name: link.roomName ?? 'Shared · ' + roomId.slice(1, 9),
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

  function accept(code) {
    requirePair(
      !stopped && draft?.role === 'host' && !draft.answer && draft.offer.expires > Date.now(),
    )
    const answer = codes.accept(draft.offer, code)
    checkParticipants('host', draft.offer.actor, answer.actor, draft.offer.roomId)
    draft.answer = answer
  }

  async function command(action, options) {
    requirePair(!stopped)
    if (draft && draft.offer.expires <= Date.now()) draft = undefined
    await resolveExpiry()
    switch (action) {
      case 'invite':
      case 'join':
      case 'pair':
      case 'connect':
        return propose(action, options)
      case 'accept':
        accept(options.code)
        break
      case 'send-answer':
        requirePair(
          draft?.response &&
            options.userId === draft.answer.actor.userId &&
            options.fingerprint === codes.fingerprint(draft.offer, draft.answer),
        )
        await sendAnswer(codes.pin(draft.offer.actor), draft.response)
        draft.response = undefined
        break
      case 'approve':
        await approve(options)
        await deliver(false)
        break
      case 'decline':
        requirePair(draft && (!options.invitation || options.invitation === draft.offer.nonce))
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
    // Membership can arrive before the next delivery tick updates shared_rooms.
    peerName(roomId, userId) {
      if (link?.roomId === roomId && link.remote.userId === userId) return link.remote.name
    },
    focus(userId) {
      if (
        draft?.role === 'host' &&
        draft.offer.roomName &&
        draft.offer.actor.userId === userId &&
        draft.offer.expires > Date.now()
      )
        return draft.offer.roomId
      if (link?.joined && !link.removed && link.roomName && link.local.userId === userId)
        return link.roomId
    },
    command: (action, options = {}) => serial(() => command(action, options)),
    async handle(request) {
      const denied = () => new Response(null, { status: 404 })
      const url = new URL(request.url)
      if (url.origin !== endpoint) return denied()
      if (url.pathname === answerPath) {
        if (stopped || draft?.role !== 'host' || !draft.offer.roomName || draft.answer || link)
          return denied()
        const current = draft
        return receiveAnswer(request, (code) =>
          serial(() => {
            requirePair(draft === current)
            accept(code)
          }),
        )
      }
      if (!exposed()) return denied()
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
