import type { PushHook } from './notifications.js'
export type { PushHook, ReviewNotice } from './notifications.js'
export type { RoomEvent, Content } from './model.js'
import { MatrixError } from './errors.js'
import { timeline } from './timeline.js'
import { payload } from './request.js'
import { plugin } from './fastify.js'
import { sessions, type Identity } from './identity.js'
import type { Storage } from './storage.js'
export { createMemoryStorage, type Storage } from './storage.js'
export { localUserId, type Identity } from './identity.js'
export { MatrixError } from './errors.js'

export interface Options<Session> {
  serverName: string
  identity: Identity<Session>
  storage: Storage
  federation?: false
  push?: PushHook
}

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
export function createMatrixServer<Session>(options: Options<Session>) {
  const { serverName, identity, storage } = options
  if (options.federation !== false && options.federation !== undefined)
    throw new Error('Federation is unavailable')
  const [host, port, ...extra] = serverName.split(':')
  if (
    !host ||
    host.length > 253 ||
    extra.length ||
    host.split('.').some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) ||
    (port !== undefined && (!/^[1-9]\d{0,4}$/.test(port) || +port > 65535))
  )
    throw new Error('Invalid server name')
  const auth = sessions(serverName, identity, storage)

  const rooms = timeline(options, auth.resolve)
  async function handle(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url)
      const { pathname } = url
      if (request.method === 'GET' && pathname === '/_matrix/client/versions')
        return json({ versions: [], unstable_features: {} })
      if (pathname === '/_matrix/client/v3/login') {
        if (request.method === 'GET')
          return json({ flows: identity.consumeLoginToken ? [{ type: 'm.login.token' }] : [] })
        if (request.method === 'POST') return json(await auth.login(await payload(request)))
      }
      if (request.method === 'POST' && pathname === '/_matrix/client/v3/logout') {
        await auth.resolve(request.headers, true)
        return json({})
      }
      if (request.method === 'GET' && pathname === '/_matrix/client/v3/account/whoami')
        return json(await auth.resolve(request.headers))
      if (pathname.startsWith('/_matrix/client/v3/')) return json(await rooms.route(request, url))
      throw new MatrixError(404, 'M_UNRECOGNIZED', 'Unknown endpoint')
    } catch (error) {
      if (error instanceof MatrixError)
        return json({ errcode: error.errcode, error: error.message }, error.status)
      return json({ errcode: 'M_UNKNOWN', error: 'Unable to process this request' }, 500)
    }
  }
  return {
    handle,
    deliverPending: rooms.deliverPending,
    revokeUser: auth.revokeUser,
    exchange: auth.exchange,
    fastify: () => plugin(handle),
  }
}
export { createDocumentStorage, type StorageDocument, type DocumentCollection } from './document.js'
export { createSQLiteStorage } from './sqlite.js'
