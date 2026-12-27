import { nativeRooms } from './native/rooms.mjs'
import { loadNativeConfig } from './native/config.mjs'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { matrixLab, isMatrixSpace } from './matrix.mjs'
import { pathToFileURL } from 'node:url'
import {
  createDocumentStorage,
  createMatrixServer,
  createMemoryStorage,
} from '@mieweb/matrix-chat-server'
import { fixtureIdentity, seedRooms } from '../superchat/fixtures.mjs'

import { engines, names, maxSize } from './engines.mjs'
import { bridge, domain, home, slot, importRoom } from './bridge.mjs'
import { workspaceArchive } from './archive.mjs'
const reply = (data, status = 200) =>
  Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
const error = (status, message) => reply({ error: message }, status)
const valid = (space) => typeof space === 'string' && /^[a-f0-9]{2}[012][a-f0-9]{29}$/.test(space)
const limit = 100

// A workspace is a bearer capability shared in the fragment. The public index
// never lists others' rooms. Limit stored history and expire old links on reuse.
export async function createLab({
  engine,
  collection,
  storage,
  samples,
  capacity = limit,
  secret = process.env.MATRIX_LAB_SECRET,
  ports,
  transport = 'matrix',
  config,
}) {
  if (!Object.hasOwn(engines, engine)) throw new Error('Unknown demo engine')
  storage ??= createDocumentStorage(collection)
  samples ??= (await import(pathToFileURL(process.env.MATRIX_LAB_SAMPLES))).samples
  if (transport !== 'bridge' && transport !== 'matrix') throw new Error('Unknown transport')
  let provider
  if (transport === 'matrix' && (config?.signer || process.env.MATRIX_NATIVE_CONFIG)) {
    provider = await nativeRooms(config ?? loadNativeConfig(engine), engine, storage)
  } else if (transport === 'matrix') {
    const path = process.env.MATRIX_HOMESERVERS
    if (!path && !config)
      throw new Error('Provide MATRIX_NATIVE_CONFIG or select bridge explicitly')
    const { federation } = await import('./federated-rooms.mjs')
    provider = federation(config ?? JSON.parse(await readFile(path, 'utf8')), engine, storage)
  }
  const native = provider ? matrixLab({ engine, samples, provider }) : undefined
  const bridgeAllowed =
    provider?.implementation !== 'typescript' || process.env.MATRIX_LAB_ENABLE_BRIDGE === '1'
  const identity = fixtureIdentity(samples)
  const peers = bridge(engine, storage, secret, ports)
  const serverName = domain(engine)
  const options = { identity, serverName, federation: false }
  const roomKey = serverName + '/rooms'
  const empty = createMatrixServer({ ...options, storage: createMemoryStorage() })
  const sessions = new Map()
  const load = (space) => (valid(space) ? peers.read(space) : undefined)

  // Build all scenarios off to the side. No partially populated space or
  // fixture login credential is persisted when an import fails.
  async function seed() {
    const staging = createMemoryStorage()
    const chat = createMatrixServer({ ...options, storage: staging })
    const rooms = await seedRooms(chat, serverName, samples)
    const state = await staging.read(roomKey)
    return { rooms, state }
  }

  async function open({ rooms, state }) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const head = await storage.read('sequence')
      const n = head?.version ?? 0
      if (!(await storage.compareAndSwap('sequence', n, 'next'))) continue
      const space =
        (n % capacity).toString(16).padStart(2, '0') +
        names.indexOf(engine) +
        randomBytes(15).toString('hex').slice(1)
      const key = slot(space)
      const previous = await storage.read(key)
      const data = { space, rooms, state }
      if (!(await storage.compareAndSwap(key, previous?.version ?? 0, JSON.stringify(data))))
        continue
      sessions.delete(engine + '/' + key)
      return data
    }
  }

  function instance({ space, rooms }) {
    const serverName = domain(home(space))
    const roomKey = serverName + '/rooms'
    const cacheKey = home(space) + '/' + slot(space)
    let active = sessions.get(cacheKey)
    if (active?.space !== space) {
      active = { space, devices: new Map() }
      sessions.set(cacheKey, active)
    }
    const { devices } = active
    const scoped = {
      async read(key) {
        if (key !== roomKey) return devices.get(key)
        const current = await load(space)
        if (!current) throw new Error('Expired demo link')
        return current.data.state
      },
      async compareAndSwap(key, expected, data) {
        if (key !== roomKey) {
          if ((devices.get(key)?.version ?? 0) !== expected) return false
          devices.set(key, { version: expected + 1, data })
          if (devices.size > 128) devices.delete(devices.keys().next().value)
          return true
        }
        if (Buffer.byteLength(data) > maxSize) throw new Error('Demo workspace full')
        const current = await load(space)
        if (current?.data.state.version !== expected) return false
        current.data.state = { version: expected + 1, data }
        return peers.write(space, current.version, JSON.stringify(current.data))
      },
    }
    const identity = fixtureIdentity(rooms.map((r) => ({ participants: r.people })))
    return createMatrixServer({ identity, serverName, storage: scoped, federation: false })
  }

  async function handle(request) {
    const { pathname } = new URL(request.url)
    const method = request.method
    if (method === 'GET' && pathname === '/_matrix/client/versions') return empty.handle(request)
    if (method === 'POST' && pathname === '/matrix/api/internal')
      return bridgeAllowed ? peers.internal(request) : error(404, 'Unknown route')
    const action = /^\/matrix\/api\/(open|session|export|import|compare)$/.exec(pathname)?.[1]
    if (method === 'POST' && action) {
      const data = await request.json().catch(() => null)
      if (!data || Array.isArray(data) || typeof data !== 'object')
        return error(400, 'Invalid request')
      if (data.transport !== undefined && !['matrix', 'bridge'].includes(data.transport))
        return error(400, 'Unknown transport')
      const fresh = action === 'import' || (action === 'open' && data.space === undefined)
      if (fresh ? (data.transport ?? transport) === 'matrix' : isMatrixSpace(data.space)) {
        if (!native) return error(503, 'Matrix unavailable')
        return native(request, action, data)
      }
      if (!bridgeAllowed) return error(404, 'Bridge unavailable')
      let workspace
      if (action === 'import') {
        let imported
        try {
          imported = await importRoom(engine, data.archive)
        } catch {
          return error(400, 'Invalid or oversized superchat/v1 archive.')
        }
        workspace = await open(imported)
      } else if (action === 'open' && data.space === undefined) workspace = await open(await seed())
      else workspace = (await load(data.space))?.data
      if (!workspace) return error(404, 'This demo has expired. Start a new one.')
      const { rooms, space, state } = workspace
      if (action === 'open' || action === 'import')
        return reply({
          rooms,
          space,
          engine,
          database: engines[engine],
          transport: 'bridge',
          serverName: domain(home(space)),
        })
      if (action === 'session') {
        if (!rooms.some((r) => r.people.some((person) => person.id === data.actor)))
          return error(403, 'Unknown participant')
        return reply(await instance(workspace).exchange(data.actor))
      }
      const room = rooms.find((r) => r.id === data.roomId)
      if (!room) return error(404, 'Unknown room')
      let archive
      try {
        archive = workspaceArchive(state, room.id, room.people)
      } catch {
        return error(
          422,
          'This history cannot be represented safely in superchat/v1. Check for redactions or missing revision context.',
        )
      }
      if (action === 'export') return reply(archive)
      return reply({ results: await peers.compare(archive) })
    }
    if (!pathname.startsWith('/_matrix/client/v3/')) return error(404, 'Unknown route')
    // Keep arbitrary room creation, membership changes, account management
    // and federation out of this anonymous exercise.
    const route = pathname.slice('/_matrix/client/v3/'.length)
    const allowed =
      (method === 'GET' &&
        /^(account\/whoami|sync|rooms\/[^/]+\/(messages|event\/[^/]+))$/.test(route)) ||
      (method === 'PUT' &&
        /^rooms\/[^/]+\/(send\/(m\.room\.message|org\.mieweb\.superchat\.reconfirm)|redact\/[^/]+)\/[^/]+$/.test(
          route,
        )) ||
      (method === 'POST' && route === 'logout')
    if (!allowed) return error(403, 'Only the demo operations are available')
    const space = request.headers.get('x-lab-id')
    if (isMatrixSpace(space) && native) return native(request)
    if (!bridgeAllowed) return error(404, 'Unknown workspace')
    const workspace = request.headers.has('authorization') && (await load(space))
    if (!workspace) return empty.handle(request)
    return instance(workspace.data).handle(request)
  }
  return Object.assign(handle, { close: provider?.close })
}
