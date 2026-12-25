import { createHash, randomBytes } from 'node:crypto'
import { MatrixError } from './errors.js'
import type { Storage } from './storage.js'

type Result<T> = T | Promise<T>
export interface Identity<Session> {
  /** Called only by the host's authenticated session exchange. */
  authenticate(session: Session): Result<{ id: string } | null>
  isActive(id: string): Result<boolean>
  /** Optional bridge to a short-lived, single-use host login ticket. */
  consumeLoginToken?(ticket: string): Result<Session | null>
  /** Additional host policy, evaluated alongside membership and room permissions. */
  authorize?(id: string, request: { method: string; path: readonly string[] }): Result<boolean>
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
  generation: number
}

export function sessions<S>(serverName: string, identity: Identity<S>, storage: Storage) {
  const key = (token: string) =>
    serverName + '/session/' + createHash('sha256').update(token).digest('hex')
  const accountKey = (id: string) => serverName + '/account/' + localUserId(id, serverName)
  async function generation(id: string) {
    const row = await storage.read(accountKey(id))
    if (row?.data === 'retired') throw invalid()
    return row?.version ?? 0
  }
  async function revokeUser(id: string, options: { retire?: boolean } = {}) {
    const account = accountKey(id)
    for (let attempt = 0; attempt < 8; attempt++) {
      const row = await storage.read(account)
      if (row?.data === 'retired') return
      if (
        await storage.compareAndSwap(
          account,
          row?.version ?? 0,
          options.retire ? 'retired' : 'revoked',
        )
      )
        return
    }
    throw new Error('Unable to revoke account, retry')
  }
  async function exchange(session: S) {
    const account = await identity.authenticate(session)
    if (!account) throw invalid()
    const issuedGeneration = await generation(account.id)
    if (!(await identity.isActive(account.id))) throw invalid()
    const user_id = localUserId(account.id, serverName)
    const access_token = randomBytes(32).toString('base64url')
    const device_id = randomBytes(16).toString('hex')
    const expires_in_ms = 3_600_000
    const data: Device = {
      generation: issuedGeneration,
      id: account.id,
      device: device_id,
      expires: Date.now() + expires_in_ms,
    }
    if (!(await storage.compareAndSwap(key(access_token), 0, JSON.stringify(data)))) throw invalid()
    // A revocation during host validation must invalidate this exchange too.
    if (issuedGeneration !== (await generation(account.id))) throw invalid()
    return { user_id, access_token, device_id, expires_in_ms }
  }

  async function resolve(headers: Headers, logout = false) {
    const value = headers.get('authorization')
    if (!value) throw new MatrixError(401, 'M_MISSING_TOKEN', 'A bearer token is required')
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(value)?.[1]
    if (!token) throw invalid()
    const row = await storage.read(key(token))
    if (!row) throw invalid()
    const device: Device | null = JSON.parse(row.data)
    if (
      !device ||
      device.expires <= Date.now() ||
      device.generation !== (await generation(device.id)) ||
      !(await identity.isActive(device.id))
    )
      throw invalid()
    if (logout && !(await storage.compareAndSwap(key(token), row.version, 'null'))) throw invalid()
    return { user_id: localUserId(device.id, serverName), device_id: device.device }
  }
  async function login(body: Record<string, unknown>) {
    if (
      body.type !== 'm.login.token' ||
      typeof body.token !== 'string' ||
      !identity.consumeLoginToken
    )
      throw new MatrixError(400, 'M_INVALID_PARAM', 'Unsupported login flow')
    const session = await identity.consumeLoginToken(body.token)
    if (session === null)
      throw new MatrixError(403, 'M_FORBIDDEN', 'Expired or invalid login ticket')
    return exchange(session)
  }
  return { exchange, resolve, login, revokeUser }
}
