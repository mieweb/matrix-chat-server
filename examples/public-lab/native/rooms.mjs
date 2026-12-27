import { randomBytes } from 'node:crypto'
import {
  createEventStorage,
  createMatrixServer,
  verifyFederationRestore,
} from '@mieweb/matrix-chat-server'
import { validateArchive } from '../../replay/archive.mjs'
import { names } from '../engines.mjs'
import { hash, home, lifetime, replay, samplesFor } from '../scenarios.mjs'
import { call, clientPath, listen, setupPath } from './https.mjs'
import { simulation } from './network.mjs'
import { membershipExercise, exerciseScope } from './membership.mjs'
import { delivery } from './delivery.mjs'

const missing = () => Object.assign(Error('Unknown workspace'), { status: 404 })
const namespace = (scope) => 'native/' + scope + '/'
const catalog = (scope) => namespace(scope) + 'directory'
const route = (id) => 'native/room/' + hash(id)
const viewer = (scope) => 'sc_view_' + scope.slice(0, 32)
const persona = (scope, id) => 'sc_user_' + hash(scope + '/' + id).slice(0, 32)
const json = async (res) => {
  if (!res.ok) throw Object.assign(Error('Native request failed'), { status: res.status })
  return res.json()
}

// Each application uses its own host storage, signing identity and HTTPS
// endpoint. Workspace scoping keeps one anonymous lab's limits and positions
// independent of another's. The invitation itself is never a database key.
export async function nativeRooms(config, engine, storage) {
  const { serverName, signer, peers: hosts } = config
  const partners = names.filter((n) => n !== engine)
  const peers = partners.map((n) => hosts[n])
  if (config.requireExistingIdentity) {
    await verifyFederationRestore({ serverName, storage, signer, expected: hosts[engine] })
  }
  const federation = {
    signer,
    peers,
    rooms: true,
    requireExistingIdentity: config.requireExistingIdentity,
  }
  const identity = {
    authenticate: (id) => ({ id }),
    isActive: (id) => /^sc_(view|user)_[a-f0-9]{32}$/.test(id),
  }
  const root = createMatrixServer({ serverName, identity, storage, federation })
  await root.federation.ready()
  const instances = new Map()
  const tokens = new Map()
  const binding = serverName + '/federation/identity'
  function runtime(scope, expires, disposable = false, dynamicMembership = false) {
    if (!/^[a-f0-9]{64}$/.test(scope) || !(expires > Date.now())) throw missing()
    if (!disposable && instances.has(scope)) return instances.get(scope)
    const key = (k) => (k === binding ? k : namespace(scope) + k)
    // For a lost-delivery exercise, authenticate and commit to an isolated
    // copy-on-write view. It lives only for the duration of this request.
    const overlay = disposable ? new Map() : null
    const scoped = {
      read: (k) => overlay?.get(k) ?? storage.read(key(k)),
      async compareAndSwap(k, v, data) {
        if (!overlay) return storage.compareAndSwap(key(k), v, data)
        if (((await scoped.read(k))?.version ?? 0) !== v) return false
        overlay.set(k, { version: v + 1, data })
        return true
      },
    }
    const chat = createMatrixServer({
      serverName,
      identity,
      storage: createEventStorage(scoped, serverName),
      federation: {
        ...federation,
        requireExistingIdentity: true,
        dynamicMembership,
        allowHistory: (_, origin) => !links.paused(scope, origin),
      },
    })
    if (!disposable) {
      if (instances.size >= 128) instances.delete(instances.keys().next().value)
      instances.set(scope, chat)
    }
    return chat
  }
  const links = simulation(config, engine, directory, runtime)
  const members = membershipExercise({
    engine,
    config,
    storage,
    directory,
    runtime,
    register,
    connected: links.connected,
    token,
  })
  const worker = delivery(
    storage,
    runtime,
    peers.map((p) => p.serverName),
    links.paused,
  )
  async function directory(scope) {
    const row = await storage.read(catalog(scope))
    if (!row) return
    const workspace = JSON.parse(row.data)
    return workspace.expires > Date.now() ? workspace : undefined
  }
  async function open(space) {
    const data = await directory(hash(space))
    if (data && data.rooms.length === data.rooms[0]?.total) return { space, rooms: data.rooms }
  }
  const mxid = (local, name) => '@' + local + ':' + hosts[name].serverName
  function participants(scope, room) {
    return [
      ...names.map((name) => mxid(viewer(scope), name)),
      ...room.people.map((p) => mxid(persona(scope, p.id), home(p.id))),
    ]
  }

  // Only the pinned lab hosts may coordinate synthetic account approvals.
  // The setup path contains signed state only. No timeline or session is copied.
  async function setup({ scope, room, state, action }) {
    if (
      !room ||
      !Array.isArray(room.people) ||
      !Array.isArray(state) ||
      !state.length ||
      room.id !== state[0]?.room_id ||
      !Number.isSafeInteger(room.expires) ||
      room.expires > Date.now() + lifetime + 60000 ||
      !room.people.every((p) => mxid(persona(scope, p.id), home(p.id)) === p.mxid)
    )
      throw missing()
    const ids = participants(scope, room)
    const proposed = state.filter((e) => e.type === 'm.room.member').map((e) => e.state_key)
    if (
      proposed.some((user) => !ids.includes(user)) ||
      ids.some((user) => !proposed.includes(user))
    )
      throw missing()
    const api = runtime(scope, room.expires).federation.rooms
    if (action === 'join') {
      for (const user of ids) {
        if (user.endsWith(':' + serverName) && user !== state[0].sender)
          state = await api.join(state, user)
      }
      return { state }
    }
    if (action !== 'install') throw missing()
    await worker.register(scope, room.expires)
    await api.install(state)
    await register(room.id, scope, room.expires)
    for (let i = 0; i < 16; i++) {
      const row = await storage.read(catalog(scope))
      const current = row ? JSON.parse(row.data) : { rooms: [], expires: room.expires }
      if (current.expires !== room.expires) throw missing()
      if (current.rooms.some((r) => r.id === room.id)) return {}
      current.rooms.push(room)
      current.rooms.sort((a, b) => a.index - b.index)
      if (await storage.compareAndSwap(catalog(scope), row?.version ?? 0, JSON.stringify(current)))
        return {}
    }
    throw Error('Concurrent workspace setup')
  }

  async function register(id, scope, expires, dynamic = false) {
    const key = route(id)
    const record = JSON.stringify({ scope, expires, ...(dynamic && { dynamic: true }) })
    if (
      !(await storage.compareAndSwap(key, 0, record)) &&
      (await storage.read(key))?.data !== record
    )
      throw missing()
  }

  async function matrix(request) {
    const path = new URL(request.url).pathname
    const history =
      request.method === 'GET' &&
      /^\/_matrix\/federation\/v1\/(?:backfill|timestamp_to_event)\/([^/]+)$/.exec(path)
    const membership =
      /^\/_matrix\/federation\/(?:v1\/make_(?:join|leave)|v2\/(?:invite|send_join|send_leave))\/([^/]+)\/[^/]+$/.exec(
        path,
      )
    if (!membership && !history && !path.startsWith('/_matrix/federation/v1/send/'))
      return root.handle(request)
    // Resolve an existing room by its opaque ID. The package still authenticates
    // the untouched request and verifies every signed event against its history.
    const lookup = membership || history
    const body = lookup ? undefined : await request.clone().json()
    let id
    try {
      id = lookup ? decodeURIComponent(lookup[1]) : body?.pdus?.[0]?.room_id
    } catch {
      throw Object.assign(Error('Invalid room path'), { status: 400 })
    }
    if (
      typeof id !== 'string' ||
      (!lookup && (!Array.isArray(body.pdus) || body.pdus.some((p) => p?.room_id !== id)))
    )
      throw missing()
    const row = await storage.read(route(id))
    if (!row) throw missing()
    const { scope, expires, dynamic } = JSON.parse(row.data)
    if (dynamic) {
      if (!links.connected(scope)) throw missing()
      return runtime(exerciseScope(scope), expires, false, true).handle(request)
    }
    if (membership) throw missing()
    if (history) return runtime(scope, expires).handle(request)
    return links.deliver(scope, body, (disposable) =>
      runtime(scope, expires, disposable).handle(request),
    )
  }

  async function token(chat, scope, id) {
    const key = scope + '/' + id
    let session = tokens.get(key)
    if (!session || session.until <= Date.now()) {
      const { access_token, expires_in_ms } = await chat.exchange(id)
      session = { token: access_token, until: Date.now() + expires_in_ms - 30000 }
      if (tokens.size >= 2048) tokens.delete(tokens.keys().next().value)
      tokens.set(key, session)
    }
    return session.token
  }
  // A trusted lab front end may pick a synthetic role. Its owning application
  // exchanges that role for a local session and performs the Matrix client call.
  async function client(request, source = engine) {
    const path = new URL(request.url).pathname.slice(clientPath.length)
    const allowed =
      request.method === 'GET'
        ? /^(sync|rooms\/[^/]+\/(members|messages|event\/[^/]+))$/.test(path)
        : request.method === 'PUT' &&
          /^rooms\/[^/]+\/(send\/(m\.room\.message|org\.mieweb\.superchat\.reconfirm)|redact\/[^/]+)\/[^/]+$/.test(
            path,
          )
    if (!allowed) throw missing()
    const scope = request.headers.get('x-demo-scope')
    const id = request.headers.get('x-demo-user')
    if (!/^[a-f0-9]{64}$/.test(scope)) throw missing()
    const data = await directory(scope)
    if (
      !data ||
      (id !== viewer(scope) &&
        !data.rooms.some((r) => r.people.some((p) => p.mxid === mxid(id, engine))))
    )
      throw missing()
    // Authenticate the caller by its pinned certificate, never by a browser
    // header. A restarted sender may have already forgotten its test setting.
    if (request.method === 'PUT' && links.blocked(scope, source))
      throw Object.assign(Error('Isolated role'), { status: 409 })
    const chat = runtime(scope, data.expires)
    request.headers.set('authorization', 'Bearer ' + (await token(chat, scope, id)))
    const res = await chat.handle(request)
    if (request.method === 'PUT' && res.ok) worker.schedule(scope, data.expires)
    return res
  }
  function user(space, name, id) {
    const scope = hash(space)
    return {
      userId: mxid(id, name),
      blocked: () => links.blocked(scope, name),
      async request(method, parts, { query, body, signal } = {}) {
        const path =
          clientPath +
          parts.map(encodeURIComponent).join('/') +
          (query ? '?' + new URLSearchParams(query) : '')
        const headers = { 'x-demo-scope': scope, 'x-demo-user': id }
        if (method === 'PUT' && links.blocked(scope, name))
          throw Object.assign(Error('Isolated role'), { status: 409 })
        if (name !== engine) return call(config, name, path, { method, headers, body, signal })
        const request = new Request('https://local' + path, {
          method,
          headers,
          body: JSON.stringify(body),
          signal,
        })
        return json(await client(request))
      },
    }
  }
  const reader = (space, name = engine) => user(space, name, viewer(hash(space)))
  const actor = (space, id) => user(space, home(id), persona(hash(space), id))
  async function create(samples, input) {
    const sources = input ? [input] : samplesFor(samples)
    const spaces = sources.map(validateArchive)
    const nonce = randomBytes(16).toString('hex')
    const space = nonce.slice(0, 2) + 'f' + nonce.slice(3)
    const scope = hash(space)
    const expires = Date.now() + lifetime
    const local = reader(space)
    const observers = partners.map((n) => reader(space, n))
    const api = runtime(scope, expires).federation.rooms
    async function provision({ title, participants: people, actions }, index) {
      const users = new Map(people.map((p) => [p.id, actor(space, p.id)]))
      const info = {
        index,
        title,
        people: people.map((p) => ({ ...p, mxid: users.get(p.id).userId })),
        expires,
        total: spaces.length,
      }
      const invites = participants(scope, info).filter((id) => id !== local.userId)
      let state = await api.create(local.userId, invites)
      const room = { id: state[0].room_id, ...info }
      const coordinate = async (name, action) => {
        const body = { scope, room, state, action }
        try {
          return await (name === engine
            ? setup(body)
            : call(config, name, setupPath, { method: 'PUT', body }))
        } catch (error) {
          // Never log room links, database errors, chat contents or credentials.
          console.warn('Sample setup failed', engine, name, action, index, error.status ?? 503)
          throw error
        }
      }
      for (const name of names) state = (await coordinate(name, 'join')).state
      await Promise.all(names.map((n) => coordinate(n, 'install')))
      const { late, ordinary } = input ? {} : sources[index]
      try {
        await replay({ id: room.id, actions, users, late, ordinary, local, observers })
      } catch (error) {
        // Disclose only a fixed phase, host and numeric status. Never log
        // the exception, room, account, event, invitation or archive.
        console.warn('Sample replay failed', engine, index, Number(error.status) || 503)
        throw error
      }
      return room
    }
    const rooms = []
    // All the sample rooms share one workspace document per app. Finish
    // installing and replaying a room before competing for that same row
    // with the next install. The three independent hosts still install in parallel.
    for (const [index, sample] of spaces.entries()) {
      rooms.push(await provision(sample, index))
    }
    return { space, rooms }
  }
  const server = await listen(config, {
    setup,
    client,
    matrix,
    network: links.local,
    membership: members.local,
  })
  await worker.resume()
  const close = () => {
    worker.close()
    server.closeAllConnections()
    server.close()
  }
  return {
    create,
    open,
    serverName,
    reader,
    actor,
    hosts,
    network: (data) =>
      Object.hasOwn(data, 'membership') ? members.request(data) : links.network(data),
    implementation: 'typescript',
    close,
  }
}
