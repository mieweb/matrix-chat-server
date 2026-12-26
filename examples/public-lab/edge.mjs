import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const ports = { hono: 4191, fastify: 4192, meteor: 4193 }
const active = { poll: 0, other: 0 }
const limit = { poll: 96, other: 24 }
const burst = 12
let credits = burst
let updated = Date.now()

// Bound expensive workspace creation across the four listeners on this guest.
// Resuming a shared room or refreshing an existing workspace costs no credit.
function mayCreate() {
  const now = Date.now()
  credits = Math.min(burst, credits + Math.max(0, now - updated) / 15000)
  updated = now
  if (credits < 1) return false
  credits--
  return true
}

function allowed(req, engine) {
  const { origin, host } = req.headers
  if (['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) return false
  if (!origin) return true
  if (/^127\.0\.0\.1:\d+$/.test(host)) return origin === 'http://' + host
  const names = engine === 'hono' ? ['lab', 'hono'] : [engine]
  return names.some((name) => origin === 'https://superchat-' + name + '.os.mieweb.org')
}

export async function serveMatrix(req, res, engine) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  const fail = (status) => {
    if (res.destroyed || res.writableEnded) return
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Request unavailable' }))
  }
  const path = req.url.split('?')[0]
  if (!Object.hasOwn(ports, engine)) return fail(404)
  if (req.method === 'GET' && path === '/matrix') {
    res.writeHead(308, { Location: '/matrix/' })
    return res.end()
  }
  if (
    req.method === 'GET' &&
    /^\/matrix\/(?:index\.html|panel\.css|[a-zA-Z0-9_.-]+\.js)?$/.test(path)
  ) {
    const file = path.slice(8) || 'index.html'
    const mime = file.endsWith('.js')
      ? 'text/javascript'
      : file.endsWith('.css')
        ? 'text/css'
        : 'text/html'
    try {
      const data = await readFile(join(process.env.MATRIX_LAB_STATIC, file))
      res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' })
      return res.end(data)
    } catch (cause) {
      return fail(cause.code === 'ENOENT' ? 404 : 503)
    }
  }
  const action = /^\/matrix\/api\/(open|session|export|import|compare|network)$/.exec(path)?.[1]
  if (
    action
      ? req.method !== 'POST'
      : !path.startsWith('/_matrix/client/') || !['GET', 'PUT', 'POST'].includes(req.method)
  )
    return fail(404)
  if (!allowed(req, engine)) return fail(403)
  if (
    req.method !== 'GET' &&
    req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json'
  )
    return fail(415)
  const target = new URL('http://127.0.0.1:' + ports[engine] + req.url)
  // The URL parser normalizes encoded dot segments and backslashes.
  if (target.pathname !== path) return fail(404)
  const kind = path === '/_matrix/client/v3/sync' ? 'poll' : 'other'
  if (active[kind] >= limit[kind]) return fail(429)
  active[kind]++
  const cancel = new AbortController()
  const abort = () => cancel.abort()
  res.once('close', abort)
  try {
    const max = action === 'import' ? 1048576 : 65536
    if (Number(req.headers['content-length']) > max) return fail(413)
    const chunks = []
    let size = 0
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > max) {
        req.resume()
        return fail(413)
      }
      chunks.push(chunk)
    }
    if (req.method === 'GET' && size) return fail(400)
    const body = req.method === 'GET' ? undefined : Buffer.concat(chunks)
    if (action === 'open' || action === 'import') {
      const data = JSON.parse(body.toString())
      if (data && Object.hasOwn(data, 'pending')) {
        // Only a poll can skip the workspace creation budget. A malformed
        // poll must never fall through to a new workspace or the bridge.
        if (
          req.headers.prefer !== 'respond-async' ||
          Object.keys(data).length !== 1 ||
          typeof data.pending !== 'string' ||
          !/^[A-Za-z0-9_-]{43}$/.test(data.pending)
        )
          return fail(400)
      } else if ((action === 'import' || data?.space === undefined) && !mayCreate())
        return fail(429)
    }
    const headers = {}
    for (const name of ['authorization', 'content-type', 'x-lab-id', 'prefer']) {
      if (req.headers[name]) headers[name] = req.headers[name]
    }
    const result = await fetch(target, {
      method: req.method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.any([
        cancel.signal,
        AbortSignal.timeout(action === 'open' || action === 'import' ? 115000 : 40000),
      ]),
    })
    const output = Buffer.from(await result.arrayBuffer())
    if (res.destroyed) return
    if (result.headers.has('retry-after'))
      res.setHeader('Retry-After', result.headers.get('retry-after'))
    res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(output)
  } catch (cause) {
    fail(cause instanceof SyntaxError ? 400 : 503)
  } finally {
    active[kind]--
    res.off('close', abort)
  }
}
