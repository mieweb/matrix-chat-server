import { createHash } from 'node:crypto'
import * as client from 'openid-client'

export const callbackPath = '/api/oidc/callback'
const fail = () => new Error('Unable to complete OpenID Connect sign-in')
const digest = (text) => createHash('sha256').update(text).digest('hex')

function checkOrigin(origin) {
  const url = new URL(origin)
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if (
    url.origin !== origin ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
  )
    throw new Error('OIDC needs an exact HTTPS or HTTP loopback origin')
  return origin
}

// Each flow and each handoff needs its own binding, even in tabs on the same origin.
// The callback is a top-level GET returning from the identity provider.
function bind(origin, key, seconds) {
  const secure = origin.startsWith('https:')
  const name = (secure ? '__Host-' : '') + 'matrix_login_' + digest(origin + '/' + key).slice(0, 24)
  const pair = name + '=' + client.randomState()
  const flags = secure ? 'Secure; Path=/' : 'Path=/api'
  const attributes = (age) => '; HttpOnly; SameSite=Lax; Max-Age=' + age + '; ' + flags
  return { pair, cookie: pair + attributes(seconds), clear: name + '=' + attributes(0) }
}

function displayName(claims) {
  for (const value of [claims.name, claims.preferred_username]) {
    if (typeof value !== 'string') continue
    const name = value
      .normalize('NFC')
      .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
      .trim()
    if (name) return Array.from(name).slice(0, 48).join('')
  }
  return 'Member'
}

// Neither the provider's tokens nor the invitation go to the browser callback.
// The two in-memory exchanges are bounded, short-lived and single-use.
function exchanges() {
  const pending = new Map()
  return {
    put(key, origin, seconds, data) {
      const now = Date.now()
      for (const [k, item] of pending) if (item.until <= now) pending.delete(k)
      if (pending.size >= 256) throw fail()
      const { pair, cookie, clear } = bind(origin, key, seconds)
      pending.set(key, { pair, clear, origin, until: now + seconds * 1000, data })
      return cookie
    },
    take(key, origin, cookies, headers) {
      const item = pending.get(key)
      if (!item || item.origin !== origin || !cookies?.split(/;\s*/).includes(item.pair))
        return null
      pending.delete(key)
      headers?.append('set-cookie', item.clear)
      return item.until > Date.now() ? item.data : null
    },
  }
}

export async function createOidc({ issuer, clientId, origins }) {
  return (await discoverOidc({ issuer, clientId }))(origins)
}

export async function discoverOidc({ issuer, clientId }) {
  if (typeof clientId !== 'string' || !clientId.trim()) throw fail()
  const server = URL.parse(issuer)
  if (
    !server ||
    server.protocol !== 'https:' ||
    server.username ||
    server.password ||
    /[?#]/.test(server.href) ||
    server.pathname.includes('/.well-known/')
  )
    throw new Error('Configure the HTTPS issuer identifier, without credentials, query or fragment')

  let config
  try {
    config = await client.discovery(
      server,
      clientId,
      { [client.clockTolerance]: 0 },
      client.None(),
      { timeout: 8, execute: [client.enableNonRepudiationChecks] },
    )
    const metadata = config.serverMetadata()
    const methods = metadata.code_challenge_methods_supported
    if (
      metadata.issuer !== issuer ||
      (methods !== undefined && (!Array.isArray(methods) || !methods.includes('S256'))) ||
      [metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri].some(
        (endpoint) => {
          const url = new URL(endpoint)
          return url.protocol !== 'https:' || url.username || url.password || url.hash
        },
      )
    )
      throw fail()
  } catch {
    throw new Error('Could not verify the OIDC issuer and HTTPS endpoints')
  }

  return function bindOrigins(origins) {
    const allowed = new Set(Array.from(origins, checkOrigin))
    if (!allowed.size) throw new Error('OIDC needs a callback origin')
    const flows = exchanges()
    const grants = exchanges()
    return {
      async start(origin, invite) {
        if (!allowed.has(origin)) throw fail()
        const state = client.randomState()
        const nonce = client.randomNonce()
        const verifier = client.randomPKCECodeVerifier()
        const url = client.buildAuthorizationUrl(config, {
          redirect_uri: origin + callbackPath,
          scope: 'openid profile',
          response_type: 'code',
          code_challenge_method: 'S256',
          code_challenge: await client.calculatePKCECodeChallenge(verifier),
          state,
          nonce,
        })
        const cookie = flows.put(state, origin, 300, { invite, nonce, verifier })
        return { url: url.href, cookie }
      },

      async callback(absoluteUrl, cookies, headers) {
        try {
          const url = new URL(absoluteUrl)
          if (url.pathname !== callbackPath || url.username || url.password || url.hash)
            throw fail()
          const state = url.searchParams.get('state')
          const flow = flows.take(state, url.origin, cookies, headers)
          if (!flow) throw fail()
          const result = await client.authorizationCodeGrant(config, url, {
            pkceCodeVerifier: flow.verifier,
            expectedNonce: flow.nonce,
            expectedState: state,
          })
          const claims = result.claims()
          const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
          if (
            claims.iss !== issuer ||
            audience.length !== 1 ||
            audience[0] !== clientId ||
            typeof claims.sub !== 'string' ||
            !claims.sub ||
            (claims.azp !== undefined && claims.azp !== clientId)
          )
            throw fail()
          const expiresAt = claims.exp * 1000
          if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw fail()
          const id = 'oidc_' + digest(JSON.stringify([claims.iss, claims.sub]))
          const login = client.randomState()
          const cookie = grants.put(login, url.origin, 60, {
            id,
            name: displayName(claims),
            invite: flow.invite,
            expiresAt,
          })
          return { login, cookie }
        } catch {
          // Provider errors may include codes, tokens, cookies and response bodies.
          throw fail()
        }
      },

      consume(login, origin, cookies, headers) {
        const account = grants.take(login, origin, cookies, headers)
        return account && account.expiresAt > Date.now() ? account : null
      },
    }
  }
}
