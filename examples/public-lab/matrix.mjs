import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { RECONFIRM, validReconfirmation } from '@mieweb/matrix-chat-server/revisions'
import { validateArchive } from '../replay/archive.mjs'
import { archiveEvents } from './archive.mjs'
import { names, engines, maxSize } from './engines.mjs'
import { workspaceJobs, workspaceSource } from './workspaces.mjs'

const message = 'm.room.message'
const visible = new Set([message, RECONFIRM, 'm.room.redaction'])
const reply = (data, status = 200) =>
  Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
const refuse = (status) => reply({ error: 'Request unavailable' }, status)
const token = () => randomBytes(32).toString('base64url')
const isText = (c) =>
  c?.msgtype === 'm.text' && typeof c.body === 'string' && c.body.trim().length > 0
const references = (event) => ({
  event_id: event.event_id,
  sender: event.sender,
  type: event.type,
  origin_server_ts: event.origin_server_ts,
  content: event.content,
  ...(event.redacts && { redacts: event.redacts }),
  ...(event.unsigned?.redacted_because && {
    unsigned: { redacted_because: { event_id: event.unsigned.redacted_because.event_id } },
  }),
})

// Expose only a single room's message events. In particular, never forward
// a host's account data, devices or other rooms to a browser.
function timeline(roomId, events) {
  return events
    .filter(
      (e) =>
        visible.has(e.type) && e.state_key === undefined && (!e.room_id || e.room_id === roomId),
    )
    .map((e) => ({ ...references(e), room_id: roomId }))
}

async function history(user, id, signal) {
  const events = []
  let from
  do {
    const page = await user.request('GET', ['rooms', id, 'messages'], {
      query: { dir: 'f', limit: '100', ...(from && { from }) },
      signal,
    })
    events.push(...timeline(id, page.chunk))
    if (!page.chunk.length || !page.end || from === page.end) break
    from = page.end
    if (events.length > 1000) throw new Error('History limit exceeded')
  } while (true)
  return events
}

async function sync(reader, id, query, signal) {
  const filter = JSON.stringify({
    room: { timeline: { limit: 100 } },
  })
  const since = query.get('since')
  const timeout = Math.min(Number(query.get('timeout') || 0), 20000)
  if (!Number.isSafeInteger(timeout) || timeout < 0) return refuse(400)
  const result = await reader.request('GET', ['sync'], {
    query: { filter, timeout: String(timeout), ...(since && { since }) },
    signal,
  })
  const join = {},
    leave = {}
  const page = result.rooms?.join?.[id]?.timeline
  if (page)
    join[id] = { timeline: { events: timeline(id, page.events), limited: page.limited === true } }
  if (result.rooms?.leave?.[id]) leave[id] = {}
  return reply({ next_batch: result.next_batch, rooms: { join, leave, invite: {} } })
}

export function matrixLab({ engine, samples, provider }) {
  const { create, open, actor, reader, hosts, serverName, implementation } = provider
  const sessions = new Map()
  const takeWorkspace = workspaceSource(
    (archive) => create(samples, archive),
    process.env.MATRIX_LAB_PREPARE_SAMPLES === '1',
  )
  const submit = workspaceJobs()
  let provisioning = 0

  async function joined(view, id, user, signal) {
    const { chunk } = await view.request('GET', ['rooms', id, 'members'], {
      query: { membership: 'join' },
      signal,
    })
    return chunk.some((e) => e.state_key === user.userId)
  }

  async function lab(action, data) {
    let workspace
    if (action === 'import' || (action === 'open' && data.space === undefined)) {
      let archive
      if (action === 'import') {
        try {
          archive = validateArchive(data.archive)
          if (Buffer.byteLength(JSON.stringify(archive)) > maxSize) return refuse(413)
        } catch {
          return refuse(400)
        }
      }
      if (provisioning >= 4) return refuse(429)
      provisioning++
      try {
        workspace = await takeWorkspace(archive)
      } finally {
        provisioning--
      }
    } else {
      if (!isMatrixSpace(data.space)) return refuse(404)
      workspace = await open(data.space)
    }
    if (!workspace) return refuse(404)
    const { space, rooms } = workspace
    if (action === 'open' || action === 'import')
      return reply({
        space,
        rooms,
        engine,
        database: engines[engine],
        serverName,
        implementation,
        transport: 'matrix',
      })
    const room = rooms.find((r) => r.id === data.roomId)
    if (!room) return refuse(404)
    const id = room.id
    if (action === 'network') {
      if (!provider.network) return refuse(404)
      return reply(await provider.network(data))
    }
    if (action === 'session') {
      const person = room.people.find((p) => p.id === data.actor)
      if (!person) return refuse(403)
      const access_token = token()
      const device_id = randomBytes(16).toString('hex')
      const user = actor(space, person.id)
      if (person.mxid !== user.userId || !(await joined(reader(space), id, user)))
        return refuse(403)
      if (sessions.size >= 2048) sessions.delete(sessions.keys().next().value)
      sessions.set(access_token, {
        space,
        id,
        user,
        device_id,
        // A native workspace has 1,024 durable transaction IDs. Leave room for
        // both peers, including the other scenarios and simultaneous writes.
        eventLimit: Math.floor(500 / rooms.length),
        expires: Math.min(room.expires, Date.now() + 3600000),
      })
      return reply({ user_id: user.userId, access_token, device_id })
    }
    if (action === 'export') {
      const events = await history(reader(space), id)
      try {
        return reply(archiveEvents({ ...room, events }, room.people))
      } catch {
        return refuse(422)
      }
    }
    if (action === 'compare') {
      const records = await Promise.all(
        names.map(async (name) => {
          const events = await history(reader(space, name), id)
          return events.sort((a, b) => a.event_id.localeCompare(b.event_id))
        }),
      )
      const baseline = records[names.indexOf(engine)]
      return reply({
        results: names.map((name, i) => ({
          engine: name,
          database: engines[name],
          serverName: hosts[name].serverName,
          implementation,
          match: isDeepStrictEqual(baseline, records[i]),
        })),
      })
    }
    return refuse(404)
  }

  async function client(request, url, space) {
    const { method, signal } = request
    const bearer = /^Bearer ([a-zA-Z0-9_-]+)$/.exec(request.headers.get('authorization'))?.[1]
    const session = sessions.get(bearer)
    if (!session || session.space !== space || session.expires <= Date.now()) return refuse(401)
    const { id, user, device_id } = session
    const path = url.pathname.slice('/_matrix/client/v3/'.length).split('/').map(decodeURIComponent)
    const query = url.searchParams
    if (method === 'POST' && url.pathname === '/_matrix/client/v3/logout') {
      sessions.delete(bearer)
      return reply({})
    }
    const view = reader(space)
    if (!(await joined(view, id, user, signal))) {
      sessions.delete(bearer)
      return refuse(403)
    }
    if (method === 'GET') {
      if (url.pathname === '/_matrix/client/v3/account/whoami')
        return reply({ user_id: user.userId, device_id })
      if (url.pathname === '/_matrix/client/v3/sync') return sync(view, id, query, signal)
    }
    if (path[0] !== 'rooms' || path[1] !== id) return refuse(403)
    const [, , op, target, txn] = path
    if (method === 'GET' && op === 'messages' && path.length === 3) {
      const events = await history(view, id, signal)
      const dir = query.get('dir')
      const limit = Number(query.get('limit') ?? 10)
      const start = Number(query.get('from') ?? (dir === 'b' ? events.length : 0))
      if (
        !['b', 'f'].includes(dir) ||
        !Number.isSafeInteger(start) ||
        start < 0 ||
        start > events.length ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100
      )
        return refuse(400)
      const end = dir === 'b' ? Math.max(0, start - limit) : Math.min(events.length, start + limit)
      const chunk = dir === 'b' ? events.slice(end, start).reverse() : events.slice(start, end)
      return reply({
        chunk,
        start: String(start),
        ...(end !== (dir === 'b' ? 0 : events.length) && { end: String(end) }),
      })
    }
    if (method === 'GET' && op === 'event' && path.length === 4) {
      const [e] = timeline(id, [await view.request('GET', path, { signal })])
      return e ? reply(e) : refuse(404)
    }
    if (
      method !== 'PUT' ||
      path.length !== 5 ||
      !txn ||
      txn.length > 200 ||
      !['send', 'redact'].includes(op)
    )
      return refuse(403)
    if (op === 'send' && ![message, RECONFIRM].includes(target)) return refuse(403)
    const body = await request.json().catch(() => null)
    if (!body || Array.isArray(body) || typeof body !== 'object') return refuse(400)
    // A role always writes at its home, even when viewing through another app.
    if (user.blocked?.()) return refuse(409)
    const events = await history(user, id, signal)
    if (
      events.length >= session.eventLimit ||
      Buffer.byteLength(JSON.stringify(events)) + Buffer.byteLength(JSON.stringify(body)) > maxSize
    )
      return refuse(413)
    if (op === 'redact') {
      if (!events.some((e) => e.event_id === target && e.sender === user.userId)) return refuse(403)
    } else if (target === RECONFIRM) {
      if (!validReconfirmation(id, events, user.userId, body)) return refuse(409)
    } else {
      if (!isText(body)) return refuse(400)
      delete body.sender
      const rel = body['m.relates_to']
      if (rel?.rel_type === 'm.replace') {
        if (!isText(body['m.new_content'])) return refuse(400)
        if (
          !events.some(
            (e) =>
              e.event_id === rel.event_id &&
              e.sender === user.userId &&
              e.type === message &&
              !e.content['m.new_content'] &&
              !e.unsigned?.redacted_because,
          )
        )
          return refuse(403)
      } else if (body['m.new_content'] || rel?.rel_type) return refuse(400)
    }
    // The originating homeserver provides transaction deduplication and the canonical event ID.
    path[4] = device_id + '-' + txn
    const { event_id } = await user.request('PUT', path, {
      body: op === 'redact' ? {} : body,
      signal,
    })
    return reply({ event_id })
  }

  return async function handle(request, action, data) {
    try {
      if (action === 'import' || (action === 'open' && data.space === undefined)) {
        if (request.headers.get('prefer') === 'respond-async') {
          return await submit(action, data, () => lab(action, data))
        }
        if (Object.hasOwn(data, 'pending')) return refuse(400)
      }
      if (action) return await lab(action, data)
      return await client(request, new URL(request.url), request.headers.get('x-lab-id'))
    } catch (error) {
      return refuse([400, 403, 404, 409, 413, 429].includes(error.status) ? error.status : 503)
    }
  }
}
export const isMatrixSpace = (space) =>
  typeof space === 'string' && /^[a-f0-9]{2}f[a-f0-9]{29}$/.test(space)
