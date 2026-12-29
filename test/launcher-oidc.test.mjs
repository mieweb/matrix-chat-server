import { strict as assert } from 'node:assert'
import { startWithEnv, folder, start } from './launcher.mjs'
import { join } from 'node:path'
import { test } from 'node:test'
import { callbackPath, createOidc } from '../cli/oidc.mjs'
import { openProfile } from '../cli/profile.mjs'
import { openRoom } from '../cli/room.mjs'
import { identityProvider, serveIssuer, clientId } from './launcher-oidc-provider.mjs'

const issuer = 'https://identity.example/tenant'
const local = 'http://127.0.0.1:3443'
const lan = 'https://192.168.1.10:4433'
const settings = { issuer, clientId, origins: [local, lan] }
const pair = (cookie) => cookie.split(';')[0]
const handoff = (response) =>
  pair(response.headers.getSetCookie().find((c) => c.includes('Max-Age=60;')))
function provider(t) {
  const mock = identityProvider(issuer)
  t.mock.method(globalThis, 'fetch', mock.respond)
  return async (origin = local) => {
    const api = await createOidc(settings)
    async function begin() {
      const start = await api.start(origin, 'local-invitation')
      assert.match(start.cookie, /HttpOnly; SameSite=Lax/)
      if (origin === lan) assert.match(start.cookie, /^__Host-.+; Secure; Path=\/$/)
      assert.ok(!start.url.includes('local-invitation'))
      const url = mock.authorize(start.url)
      const params = mock.params
      assert.equal(params.get('scope'), 'openid profile')
      assert.equal(params.get('code_challenge_method'), 'S256')
      assert.equal(params.get('client_id'), clientId)
      assert.equal(params.get('redirect_uri'), origin + callbackPath)
      assert.ok(params.get('state') && params.get('nonce') && params.get('code_challenge'))
      return { url, cookie: pair(start.cookie) }
    }
    return { api, begin, mock }
  }
}

test('OIDC validates PKCE and browser binding, hands off once and separates identical display names', async (t) => {
  const { api, begin, mock } = await provider(t)(lan)
  async function login() {
    const { url, cookie } = await begin()
    const grant = await api.callback(url, 'other=1; ' + cookie)
    assert.ok(!JSON.stringify(grant).includes('private-provider-token'))
    await assert.rejects(api.callback(url, cookie))
    assert.equal(api.consume(grant.login, local, pair(grant.cookie)), null)
    assert.equal(api.consume(grant.login, lan, cookie), null)
    const result = api.consume(grant.login, lan, pair(grant.cookie))
    assert.equal(api.consume(grant.login, lan, pair(grant.cookie)), null)
    assert.ok(result.expiresAt > Date.now())
    assert.equal(result.invite, 'local-invitation')
    assert.match(result.id, /^oidc_[0-9a-f]{64}$/)
    return result
  }
  const a = await login()
  assert.equal(a.name, 'Sasha')
  mock.claims.name = 'Renamed'
  mock.claims.aud = [clientId]
  assert.equal((await login()).id, a.id)
  mock.claims = { sub: 'person-b' }
  const b = await login()
  assert.equal(a.name, b.name)
  assert.notEqual(a.id, b.id)
})

test('OIDC rejects unregistered origins, invalid callbacks, expired flows, foreign state and cookies before exchange', async (t) => {
  const { api, begin, mock } = await provider(t)()
  await assert.rejects(api.start('https://elsewhere.example'))
  const { url, cookie } = await begin()
  await assert.rejects(api.callback(url))
  await assert.rejects(api.callback(url.href.replace(local, lan), cookie))
  await assert.rejects(api.callback(url.href.replace(callbackPath, '/wrong'), cookie))
  await assert.rejects(api.callback(url.href.replace('state=', 'state=wrong'), cookie))
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 301_000)
  await assert.rejects(api.callback(url, cookie))
  assert.equal(mock.requests, 0)
})

test('OIDC rejects invalid signatures, issuer, audience, authorized party, nonce, expiry, provider failures and replay', async (t) => {
  const { api, begin, mock } = await provider(t)()
  for (const invalid of [
    { badSignature: true },
    { claims: { iss: 'https://other.example' } },
    { claims: { aud: 'other-client' } },
    { claims: { aud: [clientId, 'other-client'], azp: clientId } },
    { claims: { azp: 'other-client' } },
    { claims: { nonce: 'wrong' } },
    { claims: { exp: Math.floor(Date.now() / 1000) - 1 } },
    { down: true },
  ]) {
    const { url, cookie } = await begin()
    Object.assign(mock, { claims: {}, badSignature: false, down: false }, invalid)
    await assert.rejects(api.callback(url, cookie), {
      message: 'Unable to complete OpenID Connect sign-in',
    })
    await assert.rejects(api.callback(url, cookie))
  }
  assert.equal(mock.requests, 7)
})

test('OIDC one-time login expires within a minute, or sooner at ID token expiry', async (t) => {
  const { api, begin, mock } = await provider(t)()
  const now = Date.now()
  let time = now
  t.mock.method(Date, 'now', () => time)
  for (const [lifetime, advance] of [
    [300, 61],
    [10, 11],
  ]) {
    const { url, cookie } = await begin()
    mock.claims.exp = Math.floor(time / 1000) + lifetime
    const grant = await api.callback(url, cookie)
    time += advance * 1000
    assert.equal(api.consume(grant.login, local, pair(grant.cookie)), null)
  }
})

test('OIDC requires S256 when the issuer advertises PKCE methods', async (t) => {
  const { mock } = await provider(t)()
  for (const methods of [[], ['plain'], 'S256', null]) {
    mock.metadata.code_challenge_methods_supported = methods
    await assert.rejects(createOidc(settings), /Could not verify/)
  }
  delete mock.metadata.code_challenge_methods_supported
  const api = await createOidc(settings)
  const start = await api.start(local)
  assert.equal(new URL(start.url).searchParams.get('code_challenge_method'), 'S256')
})

test('OIDC fails closed on insecure registration, mismatched discovery, insecure endpoints and outage', async (t) => {
  const { mock } = await provider(t)()
  await assert.rejects(createOidc({ ...settings, issuer: 'http://identity.example' }))
  await assert.rejects(createOidc({ ...settings, origins: ['http://10.0.0.1'] }))
  mock.metadata.issuer = 'https://other.example'
  await assert.rejects(createOidc(settings), /Could not verify/)
  mock.metadata.issuer = issuer
  mock.metadata.jwks_uri = 'http://keys.example'
  await assert.rejects(createOidc(settings), /Could not verify/)
  mock.down = true
  await assert.rejects(createOidc(settings), /Could not verify/)
})

test(
  'launcher exchanges an OIDC login for one Matrix device, renews it and revokes all its tokens on logout',
  { timeout: 30000 },
  async (t) => {
    const dir = folder(t)
    const { ca, issuer, mock } = await serveIssuer(t, dir)
    const args = ['--port', '0', '--data-dir', join(dir, 'profile')]
    const anonymous = await start(t, '--anon', '--port', '0', '--data-dir', join(dir, 'other'))
    const old = await anonymous.session({ name: 'Sasha' })
    await anonymous.stop()
    await assert.rejects(
      startWithEnv(
        t,
        { NODE_EXTRA_CA_CERTS: ca },
        '--oidc',
        issuer,
        '--client-id',
        clientId,
        '--port',
        '0',
        '--data-dir',
        anonymous.path,
      ),
      /different sign-in/,
    )
    const app = await startWithEnv(
      t,
      { NODE_EXTRA_CA_CERTS: ca },
      '--oidc',
      issuer,
      '--client-id',
      clientId,
      ...args,
    )
    const { origin } = app
    function post(path, body = {}, credential, cookie) {
      return fetch(origin + '/api/' + path, {
        method: 'POST',
        headers: {
          origin,
          'content-type': 'application/json',
          ...(credential && { authorization: 'Bearer ' + credential }),
          ...(cookie && { cookie }),
        },
        body: JSON.stringify(body),
      })
    }
    const who = (token) =>
      fetch(origin + '/_matrix/client/v3/account/whoami', {
        headers: { authorization: 'Bearer ' + token },
      })
    const denied = async (request) => {
      const { status } = await request
      assert.ok(status >= 400 && status < 500, 'Expected a client error, got ' + status)
    }
    await denied(post('session', { name: 'Sasha' }))
    await denied(post('session', {}, old.credential))
    const redirect = await post('oidc/start')
    assert.equal(redirect.status, 200)
    const callback = mock.authorize((await redirect.json()).url)
    assert.equal(mock.params.get('redirect_uri'), origin + callbackPath)
    const response = await fetch(callback, {
      redirect: 'manual',
      headers: { cookie: pair(redirect.headers.get('set-cookie')), 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(response.status, 303)
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    const location = new URL(response.headers.get('location'), origin)
    assert.equal(location.origin, origin)
    const login = new URLSearchParams(location.hash.slice(1)).get('login')
    assert.ok(login)
    const cookie = handoff(response)
    await denied(post('session', { login }))
    const session = await post('session', { login }, undefined, cookie)
    assert.equal(session.status, 200)
    const account = await session.json()
    assert.match(account.user_id, /^@oidc_[0-9a-f]{64}:/)
    assert.ok(account.expires_in_ms > 0 && account.expires_in_ms <= 300_000)
    assert.ok(!JSON.stringify(account).includes('private-provider-token'))
    await denied(post('session', { login }, undefined, cookie))
    const renewed = await (await post('session', {}, account.credential)).json()
    assert.equal(renewed.user_id, account.user_id)
    assert.notEqual(renewed.access_token, account.access_token)
    assert.equal((await (await who(renewed.access_token)).json()).user_id, account.user_id)
    assert.equal((await post('logout', {}, account.credential)).status, 200)
    await denied(post('session', {}, account.credential))
    for (const token of [account.access_token, renewed.access_token]) await denied(who(token))
    await app.stop()
    await assert.rejects(start(t, '--anon', ...args), /different sign-in/)
    for (const secret of [
      account.credential,
      account.access_token,
      login,
      'single-code',
      'private-provider-token',
    ])
      assert.ok(!app.output.includes(secret))
  },
)

test('two tabs can finish same-origin OIDC sign-ins independently and retire their cookies', async (t) => {
  const dir = folder(t)
  const { ca, issuer, mock } = await serveIssuer(t, dir)
  const { origin } = await startWithEnv(
    t,
    { NODE_EXTRA_CA_CERTS: ca },
    '--oidc',
    issuer,
    '--client-id',
    clientId,
    '--port',
    '0',
    '--temporary',
  )
  const jar = new Map()
  async function request(url, body) {
    const response = await fetch(url, {
      redirect: 'manual',
      method: body ? 'POST' : 'GET',
      headers: { origin, cookie: [...jar.values()].join('; '), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    for (const header of response.headers.getSetCookie()) {
      const name = header.split('=')[0]
      if (header.includes('Max-Age=0;')) assert.ok(jar.delete(name))
      else jar.set(name, pair(header))
    }
    return response
  }
  const begin = async () => (await (await request(origin + '/api/oidc/start', {})).json()).url
  const first = await begin()
  const second = await begin()
  assert.equal(jar.size, 2)
  async function callback(url, sub) {
    mock.claims.sub = sub
    const response = await request(mock.authorize(url))
    assert.equal(response.status, 303)
    assert.equal(jar.size, 2)
    const location = new URL(response.headers.get('location'), origin)
    const login = new URLSearchParams(location.hash.slice(1)).get('login')
    assert.ok(login)
    return login
  }
  const a = await callback(first, 'a')
  const b = await callback(second, 'b')
  const redeem = async (login) => {
    const response = await request(origin + '/api/session', { login })
    assert.equal(response.status, 200)
    return (await response.json()).user_id
  }
  const user = await redeem(b)
  assert.equal(jar.size, 1)
  assert.notEqual(await redeem(a), user)
  assert.equal(jar.size, 0)
})

test('a short-lived OIDC session expires for both Matrix and renewal without logout', async (t) => {
  const dir = folder(t)
  const { ca, issuer, mock } = await serveIssuer(t, dir)
  const app = await startWithEnv(
    t,
    { NODE_EXTRA_CA_CERTS: ca },
    '--oidc',
    issuer,
    '--client-id',
    clientId,
    '--port',
    '0',
    '--data-dir',
    join(dir, 'profile'),
  )
  const post = (path, body = {}, cookie) =>
    fetch(app.origin + '/api/' + path, {
      method: 'POST',
      headers: {
        origin: app.origin,
        'content-type': 'application/json',
        ...(cookie && { cookie }),
      },
      body: JSON.stringify(body),
    })
  const start = await post('oidc/start')
  const url = mock.authorize((await start.json()).url)
  mock.claims.exp = Math.floor(Date.now() / 1000) + 3
  const callback = await fetch(url, {
    redirect: 'manual',
    headers: { cookie: pair(start.headers.get('set-cookie')) },
  })
  const location = new URL(callback.headers.get('location'), app.origin)
  const login = new URLSearchParams(location.hash.slice(1)).get('login')
  const response = await post('session', { login }, handoff(callback))
  assert.equal(response.status, 200)
  const session = await response.json()
  const who = () =>
    app.request('/_matrix/client/v3/account/whoami', undefined, session.access_token)
  assert.equal((await who()).status, 200)
  await new Promise((resolve) => setTimeout(resolve, mock.claims.exp * 1000 - Date.now() + 20))
  assert.equal((await who()).status, 401)
  assert.equal((await app.session({}, session.credential)).status, 401)
})

test('concurrent first OIDC guest sign-ins share membership but receive separate devices', async (t) => {
  const options = { mode: 'oidc', issuer, clientId, temporary: true, room: 'general' }
  const profile = openProfile(options)
  t.after(profile.close)
  const host = await openRoom(profile, options)
  const login = () =>
    host.session({}, undefined, true, {
      id: 'oidc_sam',
      name: 'Sam',
      invite: host.invites.issue().code,
      expiresAt: Date.now() + 60_000,
    })
  const handle = host.server.handle
  let other
  let invites = 0
  t.mock.method(host.server, 'handle', async (request) => {
    if (new URL(request.url).pathname.endsWith('/invite')) {
      if (++invites === 1) return new Response(null, { status: 403 })
      // Finish the other login after the membership check but before this invite.
      if (invites === 2) other = await login()
    }
    return handle(request)
  })
  await assert.rejects(login(), { status: 403 })
  const first = await login()
  assert.equal(first.user_id, other.user_id)
  assert.notEqual(first.device_id, other.device_id)
  assert.deepEqual(first.people, [{ id: first.user_id, name: 'Sam' }])
})
