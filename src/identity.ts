import { createHash, randomBytes } from 'node:crypto'
import { MatrixError } from './errors.js'
import type { Storage } from './storage.js'

type Result<T> = T | Promise<T>
export interface Identity<Session> {
  /** Called only by the host's authenticated session exchange. */
  authenticate(session: Session): Result<{ id: string } | null>
  isActive(id: string): Result<boolean>
}

export function localUserId(id: string, serverName: string): string {
  const mxid = '@' + id + ':' + serverName
  if (typeof id !== 'string' || !/^[a-z0-9._=+/-]+$/.test(id) || mxid.length > 255)
    throw new MatrixError(400, 'M_INVALID_USERNAME', 'Invalid local user ID')
  return mxid
}

const invalid = () => new MatrixError(401, 'M_UNKNOWN_TOKEN', 'Invalid or expired access token')
interface Device {
  id: string
  device: string
  expires: number
}

export function sessions<S>(serverName: string, identity: Identity<S>, storage: Storage) {
  const key = (token: string) =>
    serverName + '/session/' + createHash('sha256').update(token).digest('hex')
  async function exchange(session: S) {
    const account = await identity.authenticate(session)
    if (!account || !(await identity.isActive(account.id))) throw invalid()
    const user_id = localUserId(account.id, serverName)
    const access_token = randomBytes(32).toString('base64url')
    const device_id = randomBytes(16).toString('hex')
    const expires_in_ms = 3_600_000
    const data: Device = { id: account.id, device: device_id, expires: Date.now() + expires_in_ms }
    if (!(await storage.compareAndSwap(key(access_token), 0, JSON.stringify(data)))) throw invalid()
    return { user_id, access_token, device_id, expires_in_ms }
  }

  async function resolve(headers: Headers) {
    const value = headers.get('authorization')
    if (!value) throw new MatrixError(401, 'M_MISSING_TOKEN', 'A bearer token is required')
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(value)?.[1]
    if (!token) throw invalid()
    const row = await storage.read(key(token))
    if (!row) throw invalid()
    const device: Device | null = JSON.parse(row.data)
    if (!device || device.expires <= Date.now() || !(await identity.isActive(device.id)))
      throw invalid()
    return { user_id: localUserId(device.id, serverName), device_id: device.device }
  }
  return { exchange, resolve }
}
