import { createServer } from 'node:http'
import { createServer as secureServer } from 'node:https'
import { readFileSync } from 'node:fs'
import { UserError } from './profile.mjs'
import { isRoster } from './roster.mjs'
import { answerPath } from './invitation.mjs'
import { bearer } from './room.mjs'
import { payload } from '../dist/request.js'
import { MatrixError } from '../dist/index.js'

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/panel.js', ['panel.js', 'text/javascript']],
  ['/panel.css', ['panel.css', 'text/css']],
])
const policy =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

export function routes(profile, host, options, guest = false) {
  return async (request, url, headers = new Headers()) => {
    const { pathname, searchParams } = url
    const { method } = request
    if (
      guest &&
      options.pairing &&
      (pathname === answerPath ||
        isRoster(pathname) ||
        pathname.startsWith('/_matrix/key/') ||
        pathname.startsWith('/_matrix/federation/'))
    )
      return options.pairing.handle(request)
    if (guest && options.network.peerOnly) throw new UserError('Unknown endpoint.', 404)
    if (!guest && method === 'POST' && pathname === '/api/command') {
      if (bearer(request) !== profile.owner) throw new UserError('Owner access required.', 403)
      return Response.json({ output: await host.terminal.command(await payload(request)) })
    }
    if (!guest && method === 'POST' && pathname === '/api/terminal') {
      host.terminal.attach((await payload(request)).code, bearer(request))
      return Response.json({})
    }
    if (method === 'GET' && assets.has(pathname)) {
      const [file, type] = assets.get(pathname)
      const data = readFileSync(new URL('../dist/browser/' + file, import.meta.url))
      return new Response(data, { headers: { 'content-type': type } })
    }
    if (!guest && method === 'GET' && pathname === '/api/rooms') {
      const result = await host.roomList(request)
      host.access(request)
      return Response.json(result)
    }
    if (method === 'GET' && pathname === '/api/info')
      return Response.json({
        room: host.room,
        serverName: profile.serverName,
        mode: options.mode,
        temporary: options.temporary,
        lan: !!options.guestOrigin,
        guestOnly: guest,
        linkPreviews: !guest && !!options.linkPreviews,
        pairing: !guest && !!options.pairing,
      })
    if (options.oidc && method === 'POST' && pathname === '/api/oidc/start') {
      const { invite } = await payload(request)
      if (guest) host.invites.check(invite)
      const start = await options.oidc.start(url.origin, guest ? invite : undefined)
      return Response.json({ url: start.url }, { headers: { 'set-cookie': start.cookie } })
    }
    if (options.oidc && method === 'GET' && pathname === '/api/oidc/callback') {
      try {
        const { login, cookie } = await options.oidc.callback(
          url,
          request.headers.get('cookie'),
          headers,
        )
        headers.set('location', '/#login=' + login)
        headers.append('set-cookie', cookie)
      } catch {
        // Never reflect provider errors, authorization codes or guest invitations.
        headers.set('location', '/#sign-in-failed')
      }
      return new Response(null, { status: 303, headers })
    }
    if (method === 'POST' && pathname === '/api/session') {
      const body = await payload(request)
      const principal =
        body.login &&
        options.oidc?.consume(body.login, url.origin, request.headers.get('cookie'), headers)
      return Response.json(await host.session(body, bearer(request), guest, principal), { headers })
    }
    if (method === 'POST' && pathname === '/api/logout') {
      host.logout(bearer(request), guest)
      return Response.json({})
    }
    if (method === 'GET' && pathname === '/api/people') {
      const people = await host.people(
        host.access(request, guest),
        searchParams.get('roomId'),
        guest,
      )
      host.access(request, guest)
      return Response.json({ people })
    }
    if (pathname.startsWith('/_matrix/client/')) {
      const authenticated =
        pathname !== '/_matrix/client/versions' && pathname !== '/_matrix/client/v3/login'
      if (authenticated) host.access(request, guest)
      // Only the private host can create, invite or change memberships.
      if (
        method === 'POST' &&
        pathname !== '/_matrix/client/v3/logout' &&
        !/^\/_matrix\/client\/v3\/user\/[^/]+\/filter$/.test(pathname)
      )
        throw new UserError('Room administration is private.', 403)
      const result = await (guest ? host.guestServer : host.server).handle(request)
      // A session can expire or be revoked while a long poll waits.
      if (authenticated && method === 'GET') host.access(request, guest)
      return result
    }
    throw new UserError('Unknown endpoint.', 404)
  }
}

export async function listen(port, route, address = '127.0.0.1', tls) {
  let origin
  const handler = async (req, res) => {
    const headers = new Headers()
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    try {
      if (
        !origin ||
        req.headers.host !== origin.slice(origin.indexOf('//') + 2) ||
        !req.url.startsWith('/') ||
        req.url.startsWith('//')
      )
        throw new UserError('Invalid host.', 403)
      const url = new URL(req.url, origin)
      if (url.origin !== origin || url.href !== origin + req.url)
        throw new UserError('Invalid request target.')
      const source = req.headers.origin
      if (
        (source && source !== origin) ||
        (req.method !== 'GET' && url.pathname.startsWith('/api/') && source !== origin) ||
        (req.headers['sec-fetch-site'] === 'cross-site' &&
          url.pathname !== '/' &&
          !(req.method === 'GET' && url.pathname === '/api/oidc/callback'))
      )
        throw new UserError('Invalid origin.', 403)
      if (!['GET', 'POST', 'PUT', 'DELETE'].includes(req.method))
        throw new UserError('Invalid method.', 405)
      const request = new Request(url, {
        method: req.method,
        headers: req.headers,
        ...(req.method !== 'GET' && { body: req, duplex: 'half' }),
        signal: controller.signal,
      })
      const response = await route(request, url, headers)
      // Preserve separate Set-Cookie fields for retiring the flow and issuing the handoff.
      res.setHeaders(response.headers)
      res.writeHead(response.status, {
        'cache-control': 'no-store',
        'content-security-policy': policy,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'cross-origin-resource-policy': 'same-origin',
      })
      res.end(Buffer.from(await response.arrayBuffer()))
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.destroy()
      // A one-time login can be consumed before opening the room fails.
      res.setHeaders(headers)
      const known = error instanceof UserError || error instanceof MatrixError
      const status = known ? error.status : 500
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(
        JSON.stringify({
          error: known ? error.message : 'Request failed.',
          errcode: status === 401 ? 'M_UNKNOWN_TOKEN' : 'M_UNKNOWN',
        }),
      )
    }
  }
  const listener = tls ? secureServer(tls, handler) : createServer(handler)
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(port, address, resolve)
  })
  origin = new URL((tls ? 'https://' : 'http://') + address + ':' + listener.address().port).origin
  return {
    origin,
    close: () =>
      new Promise((resolve) => {
        listener.close(resolve)
        listener.closeAllConnections()
      }),
  }
}
