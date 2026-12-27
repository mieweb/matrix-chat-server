import { MatrixError } from './errors.js'
import { localUserId } from './identity.js'

export interface ApplicationServiceOptions {
  /** Trusted homeserver origin. Only loopback may use plain HTTP. */
  baseUrl: string
  serverName: string
  /** The server-side credential issued to this application service. */
  asToken: string
  /** Match the exclusive local user namespace in the registration. */
  prefix: string
}

type RequestOptions = {
  body?: Record<string, unknown>
  query?: Record<string, string>
  signal?: AbortSignal
}

/** Server-side application service client. Never proxy untrusted routes or identities. */
export function createMatrixApplicationService(options: ApplicationServiceOptions) {
  const { baseUrl, serverName, asToken, prefix } = options
  const origin = new URL(baseUrl)
  if (
    (origin.protocol !== 'https:' &&
      !(origin.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(origin.hostname))) ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    !asToken ||
    !/^[a-z0-9_]+$/.test(prefix) ||
    !/^[a-z0-9.-]+(:[0-9]+)?$/.test(serverName)
  )
    throw new Error('Invalid Matrix application service configuration')

  async function request(
    userId: string | undefined,
    method: 'GET' | 'PUT' | 'POST',
    path: readonly string[],
    { body, query, signal }: RequestOptions = {},
  ) {
    if (path.some((part) => part === '.' || part === '..')) throw new Error('Invalid Matrix path')
    const url = new URL('/_matrix/client/v3/' + path.map(encodeURIComponent).join('/'), origin)
    for (const [name, value] of Object.entries(query ?? {})) {
      if (name === 'user_id' || name === 'access_token')
        throw new Error('Reserved Matrix parameter')
      url.searchParams.set(name, value)
    }
    if (userId) url.searchParams.set('user_id', userId)
    const timeout = AbortSignal.timeout(35000)
    const response = await fetch(url, {
      method,
      headers: { authorization: 'Bearer ' + asToken, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    const result = await response.json().catch(() => null)
    if (!response.ok)
      throw new MatrixError(
        response.status,
        [
          'M_USER_IN_USE',
          'M_FORBIDDEN',
          'M_NOT_FOUND',
          'M_LIMIT_EXCEEDED',
          'M_UNKNOWN_TOKEN',
        ].includes(result?.errcode)
          ? result.errcode
          : 'M_UNKNOWN',
        'Homeserver request failed',
      )
    if (!result || typeof result !== 'object' || Array.isArray(result))
      throw new MatrixError(502, 'M_UNKNOWN', 'Invalid homeserver response')
    return result
  }

  function user(localpart: string) {
    if (!localpart.startsWith(prefix)) throw new Error('Outside application service namespace')
    const userId = localUserId(localpart, serverName)
    return {
      userId,
      async register() {
        try {
          const result = await request(undefined, 'POST', ['register'], {
            body: { type: 'm.login.application_service', username: localpart, inhibit_login: true },
          })
          if (result.user_id !== userId) throw new Error('Unexpected Matrix user')
        } catch (error) {
          // Registration may already exist after a restart. Verify the binding.
          if (!(error instanceof MatrixError && error.errcode === 'M_USER_IN_USE')) throw error
          const result = await request(userId, 'GET', ['account', 'whoami'])
          if (result.user_id !== userId) throw new Error('Unexpected Matrix user')
        }
      },
      request: (
        method: 'GET' | 'PUT' | 'POST',
        path: readonly string[],
        options?: RequestOptions,
      ) => request(userId, method, path, options),
    }
  }
  return { serverName, user }
}
