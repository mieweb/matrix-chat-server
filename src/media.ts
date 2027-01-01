import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { MatrixError } from './errors.js'
import type { Options } from './index.js'
import { isMediaMessageType, parseMxc } from './mxc.js'
import { membership } from './rooms.js'
import type { State } from './room-store.js'

/** put consumes the entire stream and returns a fresh, immutable, private object key.
 * It must discard partial objects on failure. Keys never appear on the wire. */
export interface MediaStore {
  put(bytes: AsyncIterable<Uint8Array>, size?: number): Promise<string>
  get(key: string): Promise<AsyncIterable<Uint8Array> | null>
  remove(key: string): Promise<void>
}

export interface MediaOptions {
  store: MediaStore
  maxUploadSize: number
}

type Reservation = { owner: string; expires: number }
type Uploaded = { owner: string; key: string; type: string; size: number; filename: string }
type Resolve = (headers: Headers) => Promise<{ user_id: string }>
const missing = () => new MatrixError(404, 'M_NOT_FOUND', 'Unknown media ID')
const forbidden = () => new MatrixError(403, 'M_FORBIDDEN', 'Access denied')
const conflict = () => new MatrixError(409, 'M_CANNOT_OVERWRITE_MEDIA', 'Media already uploaded')
const tooLarge = () => new MatrixError(413, 'M_TOO_LARGE', 'Media exceeds the upload limit')
const invalid = () => new MatrixError(400, 'M_INVALID_PARAM', 'Invalid upload length')
const json = (body: unknown) => Response.json(body, { headers: { 'cache-control': 'no-store' } })

function filename(value: string | null) {
  return (value || 'download')
    .replace(/[\p{C}/\\"]/gu, '_')
    .slice(0, 255)
    .replace(/[\uD800-\uDBFF]$/, '_')
}

function disposition(type: string, name: string) {
  const mode =
    /^(image\/(png|jpeg|gif|webp|avif)|audio\/(mpeg|ogg|wav|mp4)|video\/(mp4|webm|ogg))$/.test(type)
      ? 'inline'
      : 'attachment'
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16),
  )
  return mode + "; filename*=UTF-8''" + encoded
}

function decode(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    throw missing()
  }
}

export function mediaRoutes<S>(
  options: Options<S>,
  resolve: Resolve,
  readRooms: () => Promise<{ data: State }>,
) {
  const { storage, identity, serverName, media } = options
  if (!media) return
  const { store, maxUploadSize } = media
  if (!Number.isSafeInteger(maxUploadSize) || maxUploadSize <= 0)
    throw new TypeError('media.maxUploadSize must be a positive integer')

  const serve = async (request: Request, url: URL) => {
    const { method, headers } = request
    const { pathname } = url
    const create = method === 'POST' && pathname === '/_matrix/media/v1/create'
    const upload = method === 'POST' && pathname === '/_matrix/media/v3/upload'
    const config = method === 'GET' && pathname === '/_matrix/client/v1/media/config'
    const put =
      method === 'PUT' && /^\/_matrix\/media\/v3\/upload\/([^/]+)\/([^/]+)$/.exec(pathname)
    const get =
      method === 'GET' &&
      /^\/_matrix\/client\/v1\/media\/download\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/.exec(pathname)
    const parts = put || get
    if (!create && !upload && !config && !parts)
      throw new MatrixError(404, 'M_UNRECOGNIZED', 'Unknown media endpoint')
    const { user_id: user } = await resolve(headers)
    const actor = user.slice(1, user.indexOf(':'))
    const allowed = (method: string, path: string[]) =>
      identity.authorize ? identity.authorize(actor, { method, path }) : true
    const path = pathname
      .replace(/^\/_matrix\/(?:client\/v1\/media|media\/v[13])\//, '')
      .split('/')
      .map(decode)
    if (!(await allowed(method, ['media', ...path]))) throw forbidden()
    if (config) return json({ 'm.upload.size': maxUploadSize })

    const id = parts ? decode(parts[2]) : randomBytes(32).toString('base64url')
    const uri = 'mxc://' + serverName + '/' + id
    if (parts && (decode(parts[1]) !== serverName || !parseMxc(uri))) throw missing()
    const address = serverName + '/media/' + id
    let version = 0
    const expires = Date.now() + 60 * 60 * 1000
    if (create) {
      if (!(await storage.compareAndSwap(address, 0, JSON.stringify({ owner: user, expires }))))
        throw conflict()
      return json({ content_uri: uri, unused_expires_at: expires })
    }
    if (parts) {
      const row = await storage.read(address)
      if (!row) throw missing()
      version = row.version
      const record: Reservation | Uploaded = JSON.parse(row.data)
      if ('expires' in record && record.expires <= Date.now()) throw missing()
      if (get) {
        // Knowledge of an MXC ID confers no access. Only a message from the uploader
        // can share it, and current membership, redactions and host policy apply.
        if (record.owner !== user) {
          let shared = false
          for (const room of (await readRooms()).data.rooms) {
            if (room.graph || membership(room, user) !== 'join') continue
            if (
              !room.events.some(
                (e) =>
                  e.sender === record.owner &&
                  e.type === 'm.room.message' &&
                  isMediaMessageType(e.content.msgtype) &&
                  e.content.url === uri &&
                  !e.unsigned?.redacted_because,
              )
            )
              continue
            if (await allowed('GET', ['rooms', room.id, 'messages'])) {
              shared = true
              break
            }
          }
          if (!shared) throw missing()
        }
        if ('expires' in record)
          throw new MatrixError(504, 'M_NOT_YET_UPLOADED', 'Media is pending')
        const bytes = await store.get(record.key)
        if (!bytes) throw missing()
        const name = get[3] ? filename(decode(get[3])) : record.filename
        const body = Readable.toWeb(Readable.from(bytes, { objectMode: false }), {
          strategy: { highWaterMark: 65536, size: (chunk: Uint8Array) => chunk.byteLength },
        })
        return new Response(body as ReadableStream<Uint8Array>, {
          headers: {
            'content-type': record.type,
            'content-length': String(record.size),
            'content-disposition': disposition(record.type, name),
            'cache-control': 'private, no-store',
            'content-security-policy': "default-src 'none'; sandbox",
            'x-content-type-options': 'nosniff',
          },
        })
      }
      if (record.owner !== user) throw forbidden()
      if ('key' in record) throw conflict()
    }

    const length = headers.get('content-length')
    if (length !== null && !/^\d+$/.test(length)) throw invalid()
    const declared = length === null ? undefined : Number(length)
    if (declared !== undefined && declared > maxUploadSize) throw tooLarge()
    const mime = headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    const type = mime && /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : 'application/octet-stream'
    let size = 0
    let complete = false
    let failure: MatrixError | undefined
    async function* checkedBytes() {
      const reader = request.body?.getReader()
      try {
        while (reader) {
          const part = await reader.read()
          if (part.done) break
          size += part.value.byteLength
          if (size > maxUploadSize) throw (failure = tooLarge())
          if (declared !== undefined && size > declared) throw (failure = invalid())
          yield part.value
        }
        if (declared !== undefined && size !== declared) throw (failure = invalid())
        complete = true
      } finally {
        reader?.releaseLock()
      }
    }
    // Competing PUTs write distinct objects. Only the winner can publish its key.
    const key = await store.put(checkedBytes(), declared).catch((error) => {
      throw failure ?? error
    })
    const record: Uploaded = {
      owner: user,
      key,
      type,
      size,
      filename: filename(url.searchParams.get('filename')),
    }
    try {
      if (!complete) throw failure ?? invalid()
      await resolve(headers)
      if (!(await allowed(method, ['media', ...path]))) throw forbidden()
    } catch (error) {
      await store.remove(key)
      throw error
    }
    // A thrown storage error can mean an acknowledged write lost its response.
    // Only a definite CAS failure allows us to discard this object's bytes.
    if (!(await storage.compareAndSwap(address, version, JSON.stringify(record)))) {
      await store.remove(key)
      throw conflict()
    }
    return json(put ? {} : { content_uri: uri })
  }

  return async (request: Request, url: URL) => {
    try {
      return await serve(request, url)
    } finally {
      // checkedBytes releases its lock first. Cancel any remaining input even
      // on a preflight refusal, without making the response wait for the sender.
      void request.body?.cancel().catch(() => {})
    }
  }
}
