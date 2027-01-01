import { invitations } from './terminal.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { createMatrixServer, localUserId, MatrixError } from '../dist/index.js'
import { digest, secret, label, UserError } from './profile.mjs'

const system = 'room-service'
const denied = () => new UserError('Sign in to continue.', 401)
export function bearer(request) {
  return /^Bearer ([\w-]{43})$/i.exec(request.headers.get('authorization') ?? '')?.[1]
}

export async function openRoom(profile, options) {
  const { db, storage, serverName } = profile
  await storage.recover()
  const account = db.prepare('SELECT name FROM participants WHERE id = ?')
  const identity = {
    authenticate: (id) => ({ id }),
    isActive: (id) => id === system || !!account.get(id),
    isDeviceActive: (id, hash) => id === system || device(hash)?.account === id,
  }
  const writer = new AsyncLocalStorage()
  function makeServer(federation, policy = identity) {
    const server = createMatrixServer({
      serverName,
      storage,
      identity: policy,
      federation,
      urlPreview: !!options.linkPreviews && policy === identity,
    })
    const { handle } = server
    server.handle = (request) => {
      const write =
        request.method === 'PUT' ||
        (request.method === 'POST' && new URL(request.url).pathname.endsWith('/filter'))
      const token = write && bearer(request)
      return token ? writer.run(digest(token), () => handle(request)) : handle(request)
    }
    return server
  }
  const local = makeServer(false)
  const active = () => options.pairing?.server ?? local
  db.exec(`CREATE TABLE IF NOT EXISTS launcher_rooms (
    id TEXT, name TEXT NOT NULL, participant TEXT, PRIMARY KEY(id,participant)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS launcher_names (
    room TEXT, peer TEXT, label TEXT, PRIMARY KEY(room,peer)
  ) STRICT`)
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shared_rooms'").get()) {
    db.exec(`BEGIN IMMEDIATE;
      INSERT OR IGNORE INTO launcher_rooms SELECT id,name,participant FROM shared_rooms;
      INSERT OR IGNORE INTO launcher_names SELECT id,peer,label FROM shared_rooms WHERE peer IS NOT NULL;
      DROP TABLE shared_rooms;
      COMMIT`)
  }
  function onRoom({ id, name, userId, peerId, peerName }) {
    db.prepare(
      'INSERT INTO launcher_rooms VALUES (?,?,?) ON CONFLICT(id,participant) DO UPDATE SET name=excluded.name',
    ).run(id, name, userId)
    if (peerId)
      db.prepare('INSERT OR REPLACE INTO launcher_names VALUES (?,?,?)').run(id, peerId, peerName)
  }
  async function visibleRooms(token, user) {
    const { joined_rooms } = await matrix(token, 'GET', 'joined_rooms')
    const joined = new Set(joined_rooms)
    return [
      room,
      ...db
        .prepare('SELECT id, name FROM local_rooms WHERE id<>? ORDER BY rowid')
        .all(room.id)
        .filter((entry) => joined.has(entry.id)),
      ...db
        .prepare('SELECT id, name FROM launcher_rooms WHERE participant=? ORDER BY rowid')
        .all(user)
        .filter((entry) => joined.has(entry.id))
        .map((entry) => ({ ...entry, shared: true, owner: options.pairing?.owner(entry.id) })),
    ]
  }
  async function roomList(request) {
    const token = access(request)
    const { user_id } = await matrix(token, 'GET', 'account/whoami')
    const rooms = await visibleRooms(token, user_id)
    return { rooms, focus: focusFor(user_id, rooms) }
  }
  function focusFor(user, rooms) {
    const focus = options.pairing?.focus(user)
    return focus && rooms.some((r) => r.shared && r.id === focus) ? focus : undefined
  }
  const invites = invitations()
  db.exec(`CREATE TABLE IF NOT EXISTS guest_access (
    credential TEXT PRIMARY KEY REFERENCES sessions(credential) ON DELETE CASCADE, room TEXT NOT NULL
  ) STRICT`)
  const mxid = (id) => localUserId(id, serverName)
  const service = mxid(system)
  async function matrix(token, method, path, data) {
    const response = await active().handle(
      new Request('http://local/_matrix/client/v3/' + path, {
        method,
        headers: { authorization: 'Bearer ' + token },
        body: JSON.stringify(data),
      }),
    )
    if (!response.ok) throw new UserError('Room operation unavailable.', response.status)
    return response.json()
  }
  let admin
  async function getAdmin() {
    if (!admin || admin.expiry <= Date.now()) {
      const auth = await active().exchange(system)
      admin = { token: auth.access_token, expiry: Date.now() + auth.expires_in_ms - 10000 }
    }
    return admin.token
  }
  async function ownerRequest(path, data) {
    return matrix(await getAdmin(), 'POST', path, data)
  }
  const name = options.room
  let room = db.prepare('SELECT id, name FROM local_rooms WHERE name=?').get(name)
  if (!room) {
    const { room_id: id } = await ownerRequest('createRoom', {
      name,
      creation_content: { 'm.federate': false },
    })
    db.prepare('INSERT INTO local_rooms VALUES (?, ?)').run(name, id)
    room = { id, name }
  }

  // Guests may only see the invited room even if the same external identity
  // has a local account with additional memberships.
  const guestServer = makeServer(false, {
    ...identity,
    authorize: (_id, { path }) =>
      path[0] === 'sync' || (path[0] === 'rooms' && path[1] === room.id),
  })
  async function people(token, roomId, guest = false) {
    if (guest && roomId !== room.id) throw denied()
    const { chunk } = await matrix(
      token,
      'GET',
      'rooms/' + encodeURIComponent(roomId) + '/members?membership=join',
    )
    return chunk
      .filter((e) => e.state_key !== service)
      .map(({ state_key: id }) => ({
        id,
        name: id.endsWith(':' + serverName)
          ? (account.get(id.slice(1, id.indexOf(':')))?.name ?? id)
          : (options.pairing?.peerName(roomId, id) ??
            db.prepare('SELECT label FROM launcher_names WHERE room=? AND peer=?').get(roomId, id)
              ?.label ??
            id),
      }))
  }
  function lookup(credential, guest = false) {
    if (!credential) throw denied()
    const row = db
      .prepare(
        'SELECT account, expires, room FROM sessions LEFT JOIN guest_access USING(credential) WHERE credential=? AND expires>?',
      )
      .get(digest(credential), Date.now())
    if (!row || (guest ? row.room !== room.id : row.room !== null)) throw denied()
    return row
  }
  // Keep the renewable device credential separate from short-lived Matrix
  // tokens. A logout revokes every exchange made with this device credential.
  const deviceQuery = db.prepare(`
    SELECT s.account, g.room FROM devices d JOIN sessions s USING(credential)
    LEFT JOIN guest_access g USING(credential)
    JOIN matrix_state m ON m.id=? || d.token
    WHERE d.token=? AND d.expires>? AND s.expires>?
      AND json_extract(m.data, '$.id')=s.account AND json_extract(m.data, '$.expires')>?`)
  function device(hash) {
    const now = Date.now()
    return deviceQuery.get(serverName + '/session/', hash, now, now, now)
  }
  // Matrix logout revokes one token without deleting its launcher device.
  // Check both at publication. A pending head is already committed,
  // so its recovery must succeed even if the original writer has logged out.
  db.function('mxchat_check_writer', () => {
    const hash = writer.getStore()
    if (hash && !device(hash))
      throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'Invalid or expired access token')
  })
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS mxchat_check_writer
    BEFORE UPDATE ON matrix_state
    WHEN OLD.id GLOB '*/rooms' AND json_type(OLD.data, '$.pending') IS NULL
    BEGIN SELECT mxchat_check_writer(); END;
    CREATE TEMP TRIGGER IF NOT EXISTS mxchat_check_filter_writer
    BEFORE INSERT ON matrix_state WHEN NEW.id GLOB '*/filter/*'
    BEGIN SELECT mxchat_check_writer(); END`)
  function access(request, guest = false) {
    const token = bearer(request)
    if (!token || device(digest(token))?.room !== (guest ? room.id : null)) throw denied()
    return token
  }
  function copySession(credential) {
    const { account, expires } = lookup(credential)
    const copy = secret()
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(digest(copy), account, expires)
    return copy
  }
  function logout(credential, guest) {
    lookup(credential, guest)
    db.prepare('DELETE FROM sessions WHERE credential=?').run(digest(credential))
  }
  async function session(body, credential, guest = false, principal) {
    if ((!guest && body.invite) || (body.login && (!principal || credential))) throw denied()
    if (options.mode === 'oidc' && !credential && !principal) throw denied()
    const setup = () => establishSession(body, credential, guest, principal)
    if (guest && (!credential || body.invite))
      return invites.redeem(principal ? principal.invite : body.invite, setup)
    return setup()
  }
  async function establishSession(body, credential, guest, principal) {
    let id
    if (credential) {
      id = lookup(credential, guest).account
    } else {
      const name = label(principal?.name ?? body.name, 'display name')
      id = principal?.id ?? 'u' + randomBytes(16).toString('hex')
      db.prepare(
        'INSERT INTO participants VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name',
      ).run(id, name)
      credential = secret()
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(
        digest(credential),
        id,
        principal?.expiresAt ?? Date.now() + 30 * 86400000,
      )
      if (guest)
        db.prepare('INSERT INTO guest_access VALUES (?,?)').run(digest(credential), room.id)
    }
    // Bind the Matrix token before its first authenticated room operation.
    // Time spent setting up the room counts against both session deadlines.
    const started = Date.now()
    const auth = await active().exchange(id)
    const expires = Math.min(started + auth.expires_in_ms, lookup(credential, guest).expires)
    const hash = digest(auth.access_token)
    db.prepare('INSERT INTO devices VALUES (?, ?, ?)').run(hash, digest(credential), expires)
    try {
      const path = 'rooms/' + encodeURIComponent(room.id)
      const joined = async () =>
        (await people(await getAdmin(), room.id)).some((p) => p.id === auth.user_id)
      if (!(await joined())) {
        // Even the service account's invitation is on behalf of this device.
        await writer.run(hash, async () => {
          try {
            await ownerRequest(path + '/invite', { user_id: auth.user_id })
          } catch (error) {
            // Another sign-in for this account may have joined since the first read.
            if (error.status !== 403 || !(await joined())) throw error
          }
          await matrix(auth.access_token, 'POST', path + '/join', {})
        })
      }
      const rooms = guest ? [room] : await visibleRooms(auth.access_token, auth.user_id)
      const participants = await people(auth.access_token, room.id)
      lookup(credential, guest)
      const remaining = expires - Date.now()
      if (remaining <= 0) throw denied()
      return {
        ...auth,
        expires_in_ms: remaining,
        credential,
        room,
        rooms,
        focus: guest ? undefined : focusFor(auth.user_id, rooms),
        people: participants,
      }
    } catch (error) {
      db.prepare('DELETE FROM devices WHERE token=?').run(hash)
      throw error
    }
  }
  return {
    room,
    session,
    access,
    logout,
    people,
    get server() {
      return active()
    },
    makeServer,
    onRoom,
    guestServer,
    copySession,
    roomList,
    actor(credential) {
      const { account: id } = lookup(credential)
      return { userId: mxid(id), name: account.get(id).name }
    },
    invites,
    matrix,
  }
}
