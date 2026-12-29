import { randomBytes } from 'node:crypto'
import { createMatrixServer, localUserId } from '../dist/index.js'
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
  }
  const makeServer = (federation) =>
    createMatrixServer({ serverName, storage, identity, federation })
  const server = makeServer(false)
  const mxid = (id) => localUserId(id, serverName)
  const service = mxid(system)
  async function matrix(token, method, path, data) {
    const response = await server.handle(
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
      const auth = await server.exchange(system)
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

  async function people(token, roomId) {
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
          : id,
      }))
  }
  function lookup(credential) {
    if (!credential) throw denied()
    const row = db
      .prepare('SELECT account, expires FROM sessions WHERE credential=? AND expires>?')
      .get(digest(credential), Date.now())
    if (!row) throw denied()
    return row
  }
  // Keep the renewable device credential separate from short-lived Matrix
  // tokens. A logout revokes every exchange made with this device credential.
  function access(request) {
    const token = bearer(request)
    const now = Date.now()
    if (
      !token ||
      !db
        .prepare(
          `SELECT 1 FROM devices d JOIN sessions s USING(credential)
        WHERE d.token=? AND d.expires>? AND s.expires>?`,
        )
        .get(digest(token), now, now)
    )
      throw denied()
    return token
  }
  function logout(credential) {
    lookup(credential)
    db.prepare('DELETE FROM sessions WHERE credential=?').run(digest(credential))
  }
  async function session(body, credential) {
    if (body.invite || body.login || options.mode !== 'anon') throw denied()
    let id
    if (credential) id = lookup(credential).account
    else {
      const name = label(body.name, 'display name')
      id = 'u' + randomBytes(16).toString('hex')
      db.prepare('INSERT INTO participants VALUES (?, ?)').run(id, name)
      credential = secret()
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(
        digest(credential),
        id,
        Date.now() + 30 * 86400000,
      )
    }
    const auth = await server.exchange(id)
    const path = 'rooms/' + encodeURIComponent(room.id)
    const members = await people(await getAdmin(), room.id)
    if (!members.some((p) => p.id === auth.user_id)) {
      await ownerRequest(path + '/invite', { user_id: auth.user_id })
      await matrix(auth.access_token, 'POST', path + '/join', {})
    }
    db.prepare('INSERT INTO devices VALUES (?, ?, ?)').run(
      digest(auth.access_token),
      digest(credential),
      Date.now() + auth.expires_in_ms,
    )
    return {
      ...auth,
      credential,
      room,
      rooms: [room],
      people: await people(auth.access_token, room.id),
    }
  }
  return { room, session, access, logout, people, server }
}
