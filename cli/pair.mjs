import { isDeepStrictEqual } from 'node:util'
import { answerPath, receiveAnswer, sendAnswer } from './invitation.mjs'
import { sharedRoomTarget, UserError } from './profile.mjs'
import { membership } from '../dist/rooms.js'
import { retireRoomDeliveries } from '../dist/federation/outbox.js'
import { roomStore } from '../dist/room-store.js'
import { pairingCodes } from './peer-code.mjs'
import { prepareRoom, publishRoom } from './peer-room.mjs'
import { records, select } from './links.mjs'
import { peerNetwork, retired as retiredActor } from './peer-network.mjs'
import { readRoster } from './roster.mjs'

const requirePair = (ok, message = 'Unexpected pairing step. Check status first.') => {
  if (!ok) throw new UserError(message)
}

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
  let links = store.load()
  let draft,
    stopped = false,
    timer
  const registered = new Set()
  const blocked = new Set()
  const repairs = new Map()
  const refresh = new Map()
  const build = (entries, restoring = true) =>
    peerNetwork({
      links: entries,
      signer,
      storage,
      serverName,
      codes,
      makeServer,
      store,
      restoring,
    })
  let network = await build(links, links.length > 0)
  const scope = (link) => network.rooms.get(link.roomId)
  const match = (local, remote, roomId) =>
    links.find(
      (link) =>
        link.roomId === roomId &&
        link.local.userId === local.userId &&
        link.remote.userId === remote.userId,
    )
  const update = (link, fields) => {
    Object.assign(link, fields)
    store.save(link)
  }
  // Build and validate the new allowlists before publishing a changed grant.
  async function replace(prior, next, renew = false) {
    const entries = links.filter((link) => link !== prior)
    // An explicitly re-verified pair may have moved. Its destination queue
    // spans all rooms, so change the TLS route atomically for this same key.
    // Never create a new room grant from a renewal or a roster refresh.
    const updates = []
    if (renew) {
      const move = (actor) => {
        if (
          actor.serverName !== next.remote.serverName ||
          actor.key !== next.remote.key ||
          actor.retired
        )
          return actor
        return { ...actor, endpoint: next.remote.endpoint, certificate: next.remote.certificate }
      }
      for (const [index, entry] of entries.entries()) {
        const remote = move(entry.remote)
        const updated = { ...entry, remote, contacts: entry.contacts?.map(move) }
        if (remote !== entry.remote)
          updated.local = codes.local(entry.local.userId, entry.local.name)
        if (!isDeepStrictEqual(entry, updated)) {
          entries[index] = updated
          updates.push(updated)
        }
      }
    }
    // Roster updates keep the original approval order used by focus().
    if (next && prior && next.fingerprint === prior.fingerprint)
      entries.splice(links.indexOf(prior), 0, next)
    else if (next) entries.push(next)
    const replacement = await build(entries)
    if (next) store.saveAll([...updates, next])
    else store.drop(prior)
    links = entries
    network = replacement
    for (const old of registered) if (!links.includes(old)) registered.delete(old)
    for (const old of refresh.keys()) if (!links.includes(old)) refresh.delete(old)
  }

  // A committed countersignature may outlive the short setup code if either
  // side crashes between the Matrix transaction and the launcher update.
  async function resolveExpiry() {
    if (draft && draft.offer.expires <= Date.now()) draft = undefined
    for (const link of links) {
      if (link.trusted || link.joined || link.expires > Date.now()) continue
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
      if (approved) update(link, { trusted: true, inviting: false })
      else if (!link.inviting) await replace(link)
    }
  }
  await resolveExpiry()

  function checkParticipants(role, local, remote, roomId) {
    requirePair(
      !store.revoked(remote.serverName),
      'This peer was revoked. Use a fresh profile for a new trust relationship.',
    )
    const prior = match(local, remote, roomId)
    if (prior)
      requirePair(
        prior.role === role && prior.local.key === local.key && prior.remote.key === remote.key,
        'Only the original two participants may update their address.',
      )
    const pin = network.rooms.get(roomId)?.actors.get(remote.userId)
    requirePair(!pin || pin.key === remote.key, 'This participant has a different signing key.')
    return prior
  }

  function state(link) {
    const name = link.remote.serverName
    if (store.revoked(name)) return 'disabled'
    if (!codes.match(link.local) || network.unavailable.has(name)) return 'address-changed'
    if (store.paused(name)) return 'paused'
    if (link.removed) return 'removed'
    if (blocked.has(name) || refresh.get(link)?.backoff) return 'blocked'
    return link.joined ? 'linked' : 'waiting'
  }
  function summary(link) {
    const { role, roomId, roomName, remote, fingerprint } = link
    return {
      state: state(link),
      role,
      roomId,
      roomName,
      peer: remote.serverName,
      endpoint: remote.endpoint,
      member: remote.userId,
      peerFingerprint: codes.peerFingerprint(remote),
      fingerprint,
      ...(link.contacts?.length && {
        introduced: link.contacts
          .filter((actor) => !actor.retired && !store.revoked(actor.serverName))
          .map((actor) => ({
            peer: actor.serverName,
            member: actor.userId,
            paused: store.paused(actor.serverName),
          })),
      }),
    }
  }
  async function report(options = {}) {
    if (draft && !options.selected) {
      const { role, offer, answer } = draft
      const peer = role === 'host' ? answer?.actor : offer.actor
      return {
        state: answer ? 'confirm' : 'offering',
        invitation: offer.nonce,
        role,
        roomId: offer.roomId,
        roomName: offer.roomName,
        expires: offer.expires,
        introductions: offer.introductions,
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
    const views = links.filter((link) => !store.revoked(link.remote.serverName))
    if (!options.selected && (options.peer || options.member)) {
      for (const link of links) {
        if (link.removed || !link.joined || store.revoked(link.remote.serverName)) continue
        for (const remote of link.contacts ?? []) {
          if (!remote.retired && !store.revoked(remote.serverName))
            views.push({
              ...link,
              role: 'introduced',
              remote,
              contacts: [],
              fingerprint: undefined,
            })
        }
      }
    }
    const active = select(views, options)
    if (!active.length) return { state: 'disabled' }
    const pending = await network.server.federation.pending()
    return active.length === 1
      ? { ...summary(active[0]), pending }
      : { links: active.map(summary), pending }
  }

  async function inviteRoom(userId, name) {
    requirePair(
      !db.prepare('SELECT 1 FROM local_rooms WHERE name=?').get(name),
      'That room is private. Choose a different --room for shared messages.',
    )
    const existing = db
      .prepare('SELECT id,name FROM launcher_rooms WHERE participant=? AND (id=? OR name=?)')
      .all(userId, name, name)
    const owned = []
    for (const { id, name: roomName } of existing) {
      const room = await storage.readRoom(id)
      if (room?.graph?.dynamic && room.creator === userId)
        owned.push({ id, name: roomName, history: room })
    }
    if (existing.length) {
      requirePair(
        owned.length === 1,
        'Only the room creator can invite people. Use the ID of a room you own.',
      )
      const { history, ...room } = owned[0]
      const approvals = links.filter((link) => link.roomId === room.id)
      // A legacy profile may have disconnected and discarded its only
      // pairing row. Check the signed history as well as the remaining rows.
      requirePair(
        approvals.every((link) => link.introductions) &&
          history.events.every(
            (event) =>
              event.type !== 'm.room.member' ||
              event.state_key === userId ||
              approvals.some((link) => link.remote.userId === event.state_key),
          ),
        'The existing members approved a private pair. Use a new room for group introductions.',
      )
      return room
    }
    requirePair(!name.startsWith('!'), 'Unknown room ID. Use mxchat rooms to find a room you own.')
    const id = await network.server.federation.rooms.membership.create(userId)
    await onRoom({ id, name, userId, peerId: null, peerName: null })
    return { id, name }
  }

  async function propose(action, options) {
    const { userId, code, name, roomName } = options
    requirePair(!draft, 'Finish or decline the outstanding invitation first.')
    const own = codes.local(userId, name)
    if (action === 'invite' || action === 'pair') {
      let packet, room, renewal
      if (action === 'invite') {
        const shared = await inviteRoom(userId, sharedRoomTarget(roomName))
        packet = codes.offer(own, shared.id, shared.name, true)
      } else {
        const selected = select(links, options)
        requirePair(selected.length <= 1, 'Select an existing pair with --room and --member.')
        const prior = selected[0]
        requirePair(!prior || (prior.role === 'host' && prior.local.userId === userId))
        requirePair(prior || (!roomName && !options.peer && !options.member))
        if (!prior) room = await prepareRoom(serverName, signer, userId)
        packet = codes.offer(own, prior?.roomId ?? room.id, prior?.roomName)
        renewal = prior
      }
      draft = { role: 'host', offer: packet.body, room, renewal }
      return { ...(await report()), code: packet.code }
    }
    const packet = codes.answer(own, code)
    if (action === 'join') requirePair(packet.offer.roomName, 'Use an mxchat invite invitation.')
    if (packet.offer.introductions)
      requirePair(action === 'join', 'Use mxchat join to review the room introductions.')
    const prior = checkParticipants('guest', own, packet.offer.actor, packet.offer.roomId)
    if (action === 'join')
      requirePair(!prior?.joined || prior.removed, 'You have already joined this room.')
    store.consume(packet.offer)
    draft = {
      role: 'guest',
      offer: packet.offer,
      answer: packet.body,
      response: action === 'join' ? packet.code : undefined,
    }
    return { ...(await report()), code: packet.code }
  }

  function accept(code) {
    requirePair(
      !stopped && draft?.role === 'host' && !draft.answer && draft.offer.expires > Date.now(),
    )
    const answer = codes.accept(draft.offer, code)
    const prior = checkParticipants('host', draft.offer.actor, answer.actor, draft.offer.roomId)
    if (draft.renewal) requirePair(prior === draft.renewal)
    if (draft.offer.introductions) requirePair(!prior?.joined || prior.removed, 'Already joined.')
    draft.answer = answer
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
    if (role === 'guest' && offer.introductions) requirePair(draft.consented)
    const { roomId, expires } = offer
    const prior = checkParticipants(role, local, remote, roomId)
    const renew = prior && !offer.introductions
    const candidate = {
      role,
      local,
      remote,
      roomId,
      roomName: offer.roomName,
      expires,
      fingerprint,
      joined: !!(renew && prior.joined),
      trusted: !!(renew && prior.trusted),
      removed: !!(renew && prior.removed),
      introductions: !!(offer.introductions || prior?.introductions),
      contacts: prior?.contacts ?? [],
    }
    if (room) await publishRoom(storage, room)
    await replace(prior, candidate, renew)
    draft = undefined
    blocked.delete(remote.serverName)
    repairs.delete(roomId)
    return candidate
  }

  // Only the selected room owner can introduce people. An offline owner
  // leaves the previously verified directory available for direct traffic.
  function requestRoster(link) {
    return readRoster({
      serverName,
      signer,
      owner: link.remote,
      roomId: link.roomId,
      known: link.contacts,
      codes,
    })
  }

  async function installRoster(link, actors, room) {
    // The signed room state can retire a contact even during an owner
    // outage. A late directory response cannot undo that removal.
    const contacts = room
      ? actors.map((actor) =>
          !actor.retired && membership(room, actor.userId) === 'leave'
            ? retiredActor(actor)
            : actor,
        )
      : actors
    if (isDeepStrictEqual(link.contacts ?? [], contacts)) return link
    const next = { ...link, contacts }
    await replace(link, next)
    return next
  }

  const scheduleRefresh = (link) => refresh.set(link, { due: Date.now() + 4000 })

  // Only the read runs outside the command queue. Replacing a link, pausing
  // its owner or closing the profile invalidates that exact request.
  function pollRoster(link, force) {
    const prior = refresh.get(link)
    if (prior?.pending || (!force && prior?.due > Date.now())) return
    const request = { pending: true, backoff: prior?.backoff }
    refresh.set(link, request)
    function complete(actors) {
      if (stopped || refresh.get(link) !== request) return
      serial(async () => {
        if (stopped || refresh.get(link) !== request || link.removed) return
        try {
          const room = await storage.readRoom(link.roomId)
          if (stopped) return
          if (
            !room ||
            [link.local, link.remote].some((a) => membership(room, a.userId) !== 'join')
          ) {
            update(link, { removed: true })
            refresh.delete(link)
            return
          }
          if (actors) {
            scheduleRefresh(await installRoster(link, actors, room))
            return
          }
        } catch {
          // Keep the last verified roster if a request or installation failed.
        }
        const backoff = Math.min(60_000, (request.backoff || 4000) * 2)
        refresh.set(link, { backoff, due: Date.now() + backoff })
      })
    }
    requestRoster(link).then(complete, () => complete())
  }

  async function synchronize(link, force) {
    const { role, roomId, local, remote } = link
    if (link.removed) return
    const online = scope(link).online(remote.serverName) || network.canRetryInvite(link)
    if (!online && !link.contacts?.length) return
    let room = await storage.readRoom(roomId)
    if (link.joined && room && link.contacts?.length)
      link = await installRoster(link, link.contacts, room)
    if (!online) return
    const stateOf = (actor) => room && membership(room, actor.userId)
    if (!link.joined) {
      const members = scope(link).server.federation.rooms.membership
      if (role === 'host' && !['invite', 'join'].includes(stateOf(remote))) {
        // A failed key check cannot have delivered an invite. Once a signed
        // PUT is dispatched, a lost reply may hide a durable countersignature.
        const earlierAttempt = link.inviting
        await members.invite(roomId, local.userId, remote.userId, (inviting) => {
          if (earlierAttempt) return
          if (inviting) requirePair(link.expires > Date.now())
          update(link, { inviting })
        })
        update(link, { trusted: true, inviting: false })
        return
      }
      if (role === 'guest' && stateOf(local) !== 'join') {
        const invites = await members.invites(local.userId)
        const invited = invites.some((i) => i.room_id === roomId && i.sender === remote.userId)
        if (!invited) {
          if (link.trusted) update(link, { removed: true })
          return
        }
        if (!link.trusted) update(link, { trusted: true })
        // Install author keys first. A late join can contain signed events
        // from other guests, including people who have since left.
        if (link.introductions) link = await installRoster(link, await requestRoster(link))
        await scope(link).server.federation.rooms.membership.join(roomId, local.userId)
        room = await storage.readRoom(roomId)
      }
      if (stateOf(local) !== 'join' || stateOf(remote) !== 'join') return
      update(link, { joined: true, trusted: true })
      scheduleRefresh(link)
    }
    if (stateOf(local) !== 'join' || stateOf(remote) !== 'join') {
      update(link, { removed: true })
      return
    }
    if (!registered.has(link)) {
      await onRoom({
        id: roomId,
        name: link.roomName ?? 'Shared · ' + roomId.slice(1, 9),
        userId: local.userId,
        peerId: remote.userId,
        peerName: remote.name,
      })
      registered.add(link)
    }
    if (link.introductions && role === 'guest') pollRoster(link, force)
  }

  async function retireDeliveries() {
    const retired = new Map()
    for (const [id, room] of network.rooms) {
      // Keep direct routes for the owner's kick and any in-flight events.
      // Another local account may still have the same introduction.
      const keep = new Set(room.links.map((link) => link.remote.serverName))
      const ended = new Set()
      for (const link of room.links) {
        for (const actor of link.contacts ?? []) {
          if (link.removed || actor.retired) ended.add(actor.serverName)
          else keep.add(actor.serverName)
        }
      }
      for (const name of keep) ended.delete(name)
      if (ended.size) retired.set(id, ended)
    }
    // A permanent disconnect covers every room, including legacy pairings
    // that no longer have a link row. A pause must keep all their deliveries.
    const revoked = store.revokedServers()
    if (retired.size || revoked.size)
      await retireRoomDeliveries(storage, serverName, retired, revoked)
  }

  async function deliver(force = false) {
    await resolveExpiry()
    const failed = new Set()
    for (const link of [...links]) {
      try {
        await synchronize(link, force)
      } catch {
        failed.add(link.remote.serverName)
      }
    }
    // A failure at one destination must never prevent other queues draining.
    const pending = await network.server.federation.pending()
    if (pending) await retireDeliveries()
    await Promise.all(
      [...network.routes.keys()].filter(network.online).map(async (destination) => {
        try {
          if (pending) await network.server.federation.flush(destination)
        } catch {
          failed.add(destination)
        }
      }),
    )
    const checks = []
    for (const [roomId, room] of network.rooms) {
      if (!force && (repairs.get(roomId) ?? 0) > Date.now()) continue
      repairs.set(roomId, Date.now() + 60_000)
      const saved = await storage.readRoom(roomId)
      if (
        !saved?.graph ||
        !room.links.some((link) => membership(saved, link.local.userId) === 'join')
      )
        continue
      for (const destination of saved.graph.destinations) {
        if (!room.online(destination)) continue
        checks.push(
          room.server.federation.rooms
            .repair(roomId, destination)
            .catch(() => failed.add(destination)),
        )
      }
    }
    await Promise.all(checks)
    blocked.clear()
    for (const name of failed) blocked.add(name)
  }

  function targetServer(options) {
    const candidates = new Set()
    for (const link of select(links, { roomName: options.roomName })) {
      for (const actor of [link.remote, ...(link.contacts ?? [])]) {
        if (
          !actor.retired &&
          !store.revoked(actor.serverName) &&
          (!options.member || options.member === actor.userId) &&
          (!options.peer || options.peer === actor.serverName)
        )
          candidates.add(actor.serverName)
      }
    }
    requirePair(
      candidates.size === 1,
      'Select one server with --peer SERVER. Run mxchat status to see the choices.',
    )
    return [...candidates][0]
  }

  function cancelRefreshes(name) {
    for (const link of refresh.keys()) if (link.remote.serverName === name) refresh.delete(link)
  }

  async function command(action, options) {
    requirePair(!stopped)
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
        if (draft.offer.introductions)
          requirePair(options.introductions === true, 'Approve room introductions before sending.')
        await sendAnswer(codes.pin(draft.offer.actor), draft.response)
        draft.consented = true
        draft.response = undefined
        break
      case 'approve': {
        const link = await approve(options)
        await deliver()
        return report({ selected: link.fingerprint })
      }
      case 'decline':
        requirePair(draft && (!options.invitation || options.invitation === draft.offer.nonce))
        draft = undefined
        break
      case 'disconnect': {
        const name = targetServer(options)
        cancelRefreshes(name)
        store.revoke(name)
        network = await build(links)
        await retireDeliveries()
        break
      }
      case 'pause':
      case 'resume': {
        const name = targetServer(options)
        if (action === 'pause') cancelRefreshes(name)
        store.pause(name, action === 'pause')
        if (action === 'resume') await deliver(true)
        break
      }
      case 'remove': {
        const choices = select(links, options).filter(
          (link) =>
            link.role === 'host' &&
            link.local.userId === options.userId &&
            link.joined &&
            !link.removed &&
            !store.revoked(link.remote.serverName),
        )
        requirePair(
          choices.length === 1,
          'Choose a room and one of its members with --room and --member.',
        )
        const link = choices[0]
        await scope(link).server.federation.rooms.membership.kick(
          link.roomId,
          link.local.userId,
          link.remote.userId,
        )
        await deliver()
        break
      }
      case 'retry':
        requirePair(
          [...network.routes.keys()].some(network.online) || links.some(network.canRetryInvite),
        )
        await deliver(true)
        break
      case 'status':
        break
      default:
        throw new UserError('Unknown pairing command')
    }
    return report(options)
  }

  // Serialize owner actions with delivery. A signed request from another
  // server must remain serviceable during a simultaneous flush.
  let idle = Promise.resolve()
  function serial(work) {
    const result = idle.then(work)
    idle = result.catch(() => {})
    return result
  }
  function tick() {
    if (stopped) return
    timer = setTimeout(() => serial(() => deliver()).then(tick, tick), 1500)
    timer.unref()
  }
  if (autoRetry) tick()
  return {
    get server() {
      return network.server
    },
    peerName(roomId, userId) {
      return network.rooms.get(roomId)?.actors.get(userId)?.name
    },
    owner(roomId) {
      const link = network.rooms.get(roomId)?.links[0]
      return link && (link.role === 'host' ? link.local : link.remote).name
    },
    focus(userId) {
      if (
        draft?.role === 'host' &&
        draft.offer.roomName &&
        draft.offer.actor.userId === userId &&
        draft.offer.expires > Date.now()
      )
        return draft.offer.roomId
      return links.findLast(
        (link) =>
          link.joined &&
          !link.removed &&
          link.roomName &&
          link.local.userId === userId &&
          !store.revoked(link.remote.serverName),
      )?.roomId
    },
    command: (action, options = {}) => serial(() => command(action, options)),
    async handle(request) {
      const denied = () => new Response(null, { status: 404 })
      const url = new URL(request.url)
      if (stopped || url.origin !== endpoint) return denied()
      if (url.pathname === answerPath) {
        if (draft?.role !== 'host' || !draft.offer.roomName || draft.answer) return denied()
        const current = draft
        return receiveAnswer(request, (code) =>
          serial(() => {
            requirePair(current === draft)
            accept(code)
          }),
        )
      }
      try {
        const active = network
        return await active.handle(request, () => !stopped && network === active)
      } catch {
        return denied()
      }
    },
    async close() {
      stopped = true
      refresh.clear()
      clearTimeout(timer)
      await idle
    },
  }
}
