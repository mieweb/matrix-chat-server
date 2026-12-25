import { createHash } from 'node:crypto'
import { MatrixError } from './errors.js'
import type { Content } from './model.js'
import type { Storage } from './storage.js'

const invalid = () => new MatrixError(400, 'M_INVALID_PARAM', 'Unknown or unsupported sync filter')
const maximum = 100

// Only accept the subset we can apply. Ignoring even one field can return
// events the caller explicitly excluded.
function field(value: unknown, name: string): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  if (Object.keys(value).some((key) => key !== name)) throw invalid()
  return (value as Content)[name]
}

function timelineLimit(filter: unknown): number {
  const room = field(filter, 'room')
  if (room === undefined) return maximum
  const timeline = field(room, 'timeline')
  if (timeline === undefined) return maximum
  const limit = field(timeline, 'limit')
  if (limit === undefined) return maximum
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0 || limit > maximum)
    throw invalid()
  return limit
}

export function filters(storage: Storage, serverName: string, userId: string) {
  const prefix = serverName + '/filter/' + userId + '/'
  async function lookup(id: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(id)) return
    const row = await storage.read(prefix + id)
    if (row) return JSON.parse(row.data)
  }

  async function route(method: string, path: string[], body: Content) {
    if (path[1] !== userId) throw new MatrixError(403, 'M_FORBIDDEN', 'Not your filter')
    if (method === 'POST' && path.length === 3) {
      timelineLimit(body)
      // Definitions are immutable and have a single allowed key at each level.
      // Repeated SDK starts should reuse the same account-scoped record.
      const data = JSON.stringify(body)
      const id = createHash('sha256').update(prefix).update(data).digest('base64url')
      if (!(await storage.compareAndSwap(prefix + id, 0, data))) {
        const row = await storage.read(prefix + id)
        if (row?.data !== data) throw new MatrixError(503, 'M_UNKNOWN', 'Unable to save filter')
      }
      return { filter_id: id }
    }
    if (method === 'GET' && path.length === 4) {
      const filter = await lookup(path[3])
      if (!filter) throw new MatrixError(404, 'M_NOT_FOUND', 'Unknown filter')
      return filter
    }
    throw new MatrixError(404, 'M_UNRECOGNIZED', 'Unknown endpoint')
  }

  async function limit(query: URLSearchParams) {
    const values = query.getAll('filter')
    if (!values.length) return maximum
    if (values.length !== 1) throw invalid()
    const [value] = values
    if (!value.startsWith('{')) return timelineLimit(await lookup(value))
    try {
      return timelineLimit(JSON.parse(value))
    } catch {
      throw invalid()
    }
  }

  return { route, limit }
}
