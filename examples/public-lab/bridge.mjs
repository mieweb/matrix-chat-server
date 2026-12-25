import { isDeepStrictEqual } from 'node:util'
import { createMatrixServer, createMemoryStorage } from '@mieweb/matrix-chat-server'
import { replayArchive, validateArchive } from '../replay/archive.mjs'
import { fixtureIdentity } from '../superchat/fixtures.mjs'
import { workspaceArchive } from './archive.mjs'

export const engines = { hono: 'SQLite', fastify: 'ChimeraDB', meteor: 'MongoDB' }
const localPorts = { hono: 4191, fastify: 4192, meteor: 4193 }
export const names = Object.keys(engines)
export const home = (space) => names[Number(space[2])]
export const domain = (engine) => 'superchat-' + engine + '.os.mieweb.org'
export const slot = (space) => 'workspace/' + space.slice(0, 2)
export const maxSize = 512 * 1024

export async function importRoom(engine, input) {
  const archive = validateArchive(input)
  const serverName = domain(engine)
  const storage = createMemoryStorage()
  const chat = createMatrixServer({
    serverName,
    storage,
    identity: fixtureIdentity([archive]),
    federation: false,
  })
  const { roomId } = await replayArchive(chat, archive)
  const state = await storage.read(serverName + '/rooms')
  if (Buffer.byteLength(state.data) > maxSize) throw new Error('Too large')
  return { rooms: [{ id: roomId, title: archive.title, people: archive.participants }], state }
}

// All three lab processes live on the same guest. Requests stay on loopback.
// The creating database serializes writes. The other hosts retain a copy
// after each read or write and refresh it before returning authorized history.
export function bridge(engine, storage, secret, ports = localPorts) {
  async function local({ op, key, version, data, archive }) {
    if (op === 'compare') {
      const imported = await importRoom(engine, archive)
      const room = imported.rooms[0]
      // Bound verification data independently of live room slots.
      const key = 'comparison'
      const old = await storage.read(key)
      if (!(await storage.compareAndSwap(key, old?.version ?? 0, JSON.stringify(imported))))
        throw new Error('Comparison busy')
      const saved = JSON.parse((await storage.read(key)).data)
      const match = isDeepStrictEqual(workspaceArchive(saved.state, room.id, room.people), archive)
      return { engine, database: engines[engine], match }
    }
    if (!/^workspace\/[0-9a-f]{2}$/.test(key)) throw new Error('Unexpected storage key')
    if (op === 'read') return (await storage.read(key)) ?? null
    if (op === 'write') return storage.compareAndSwap(key, version, data)
    throw new Error('Unknown operation')
  }
  async function call(target, payload) {
    if (target === engine) return local(payload)
    if (!secret || !Object.hasOwn(ports, target)) throw new Error('Peer unavailable')
    const response = await fetch('http://127.0.0.1:' + ports[target] + '/matrix/api/internal', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-matrix-lab-secret': secret },
      redirect: 'error',
      signal: AbortSignal.timeout(9000),
      body: JSON.stringify(payload),
    })
    if (!response.ok) throw new Error('Peer unavailable')
    return response.json()
  }
  async function mirror(owner, key, row) {
    const copy = 'replica/' + owner + '/' + key
    for (let i = 0; i < 5; i++) {
      const old = await storage.read(copy)
      if (old && JSON.parse(old.data).version >= row.version) return
      if (await storage.compareAndSwap(copy, old?.version ?? 0, JSON.stringify(row))) return
    }
    throw new Error('Busy replica')
  }
  return {
    async internal(request) {
      if (!secret || request.headers.get('x-matrix-lab-secret') !== secret)
        return new Response(null, { status: 404 })
      return Response.json(await local(await request.json()))
    },
    async read(space) {
      const owner = home(space)
      const key = slot(space)
      const row = await call(owner, { op: 'read', key })
      if (!row || JSON.parse(row.data).space !== space) return
      if (owner !== engine) await mirror(owner, key, row)
      return { version: row.version, data: JSON.parse(row.data) }
    },
    async write(space, version, data) {
      const owner = home(space)
      const key = slot(space)
      const saved = await call(owner, { op: 'write', key, version, data })
      if (saved && owner !== engine) await mirror(owner, key, { version: version + 1, data })
      return saved
    },
    compare: (archive) => Promise.all(names.map((name) => call(name, { op: 'compare', archive }))),
  }
}
