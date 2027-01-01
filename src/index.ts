import { federation as nativeFederation, type FederationOptions } from './federation/index.js'
export type { FederationOptions } from './federation/index.js'
export type { Peer as FederationPeer } from './federation/transport.js'
export { verifyFederationRestore } from './federation/restore.js'
export { publicKey as federationPublicKey } from './federation/signing.js'
import { assertServerName } from './server-name.js'
import type { PushHook } from './notifications.js'
export type { PushHook, ReviewNotice } from './notifications.js'
export type { RoomEvent, Content } from './model.js'
import { MatrixError } from './errors.js'
import { mediaRoutes, type MediaOptions } from './media.js'
export type { MediaOptions, MediaStore } from './media.js'
export { parseMxc, mxcDownloadPath } from './mxc.js'
import { previewRoute, type UrlPreviewResolver } from './url-preview.js'
export type { UrlPreview, UrlPreviewResolver } from './url-preview.js'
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
  federation?: false | FederationOptions
  push?: PushHook
  /** Enable the local authenticated Matrix media repository. */
  media?: MediaOptions
  /** Off by default. Opt into public HTTPS previews or provide a trusted resolver. */
  urlPreview?: boolean | UrlPreviewResolver
}

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
export function createMatrixServer<Session>(options: Options<Session>) {
  const { serverName, identity, storage } = options
  assertServerName(serverName)
  const config = options.federation
  const auth = sessions(serverName, identity, storage, !!(config && config.deviceTypes?.length))
  const federation =
    config === false || config === undefined
      ? undefined
      : nativeFederation(serverName, storage, auth, config, options.push)
  const rooms = timeline(options, auth, federation)
  const media = mediaRoutes(options, auth.resolve, rooms.read)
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
      const preview = request.method === 'GET' ? previewRoute(pathname) : undefined
      if (preview || pathname.startsWith('/_matrix/client/v3/')) {
        const result = await rooms.route(request, url, preview)
        return result instanceof Response ? result : json(result)
      }
      if (
        media &&
        (pathname.startsWith('/_matrix/media/') || pathname.startsWith('/_matrix/client/v1/media/'))
      )
        return await media(request, url)
      if (
        federation &&
        (pathname.startsWith('/_matrix/key/') || pathname.startsWith('/_matrix/federation/'))
      )
        return json(await federation.route(request, url))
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
    federation: federation?.api,
    fastify: () => plugin(handle, federation?.api.ready, !!media),
  }
}
export { createDocumentStorage, type StorageDocument, type DocumentCollection } from './document.js'
export { createSQLiteStorage } from './sqlite.js'
export { createEventStorage, type EventStorage } from './event-storage.js'
