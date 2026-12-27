// External browsers never reach these listeners. A provisioned application
// certificate permits initial room setup and synthetic client sign-in only.
// Room replication uses the package's signed Matrix endpoints independently.
import { createServer, request } from 'node:https'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'

export const membershipPath = '/_lab/membership'
export const networkPath = '/_lab/network'
export const setupPath = '/_lab/initial-state'
export const clientPath = '/_matrix/client/v3/'
const tooLarge = () => Object.assign(new Error('Request limit exceeded'), { status: 413 })
async function bytes(stream, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > limit) throw tooLarge()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function call(config, target, path, { method, headers, body, signal }) {
  const peer = config.peers[target]
  const data = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = request(
      peer.baseUrl,
      {
        ...config.https,
        ca: peer.ca,
        agent: false,
        rejectUnauthorized: true,
        method,
        path,
        headers: { 'content-type': 'application/json', ...headers },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(30000)])
          : AbortSignal.timeout(30000),
      },
      (res) => {
        bytes(res, 2 * 1024 * 1024)
          .then((buffer) => {
            if (res.statusCode !== 200)
              throw Object.assign(Error('Lab request refused'), { status: res.statusCode })
            return JSON.parse(buffer.toString('utf8'))
          })
          .then(resolve, reject)
      },
    )
    req.on('error', reject)
    req.end(data)
  })
}

export async function listen(config, handlers) {
  const partners = Object.entries(config.peers).filter(
    ([, p]) => p.serverName !== config.serverName,
  )
  const allowed = new Map(
    partners.map(([name, p]) => [new X509Certificate(p.ca).fingerprint256, name]),
  )
  // Matrix peers authenticate their own transactions with X-Matrix. Only
  // the lab-specific operations below also require a client certificate.
  const server = createServer(
    {
      ...config.https,
      requestCert: true,
      rejectUnauthorized: false,
      ca: partners.map(([, p]) => p.ca),
      requestTimeout: 30000,
    },
    async (req, res) => {
      const { method, url, headers } = req
      const reply = (status, data) => {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(data)
      }
      try {
        const signed = url.startsWith('/_matrix/federation/') || url.startsWith('/_matrix/key/')
        const source =
          req.socket.authorized && allowed.get(req.socket.getPeerCertificate().fingerprint256)
        if (!signed && !source) return reply(403, '{}')
        if (!['GET', 'PUT'].includes(method)) return reply(405, '{}')
        const raw = method === 'PUT' ? await bytes(req, signed ? 65536 : 256 * 1024) : undefined
        if (url === membershipPath && method === 'PUT' && handlers.membership) {
          const answer = await handlers.membership(JSON.parse(raw.toString('utf8')), source)
          return reply(200, JSON.stringify(answer))
        }
        if (url === networkPath && method === 'PUT') {
          const answer = await handlers.network(JSON.parse(raw.toString('utf8')))
          return reply(200, JSON.stringify(answer))
        }
        if (url === setupPath && method === 'PUT') {
          const answer = await handlers.setup(JSON.parse(raw.toString('utf8')))
          return reply(200, JSON.stringify(answer))
        }
        if (!signed && !url.startsWith(clientPath)) return reply(404, '{}')
        const message = new Request('https://local' + url, { method, headers, body: raw })
        if (message.url !== 'https://local' + url) return reply(400, '{}')
        const result = signed
          ? await handlers.matrix(message)
          : await handlers.client(message, source)
        reply(result.status, Buffer.from(await result.arrayBuffer()))
      } catch (error) {
        reply([400, 403, 404, 409, 413, 429].includes(error.status) ? error.status : 503, '{}')
      }
    },
  )
  server.listen(config.port, '127.0.0.1')
  await once(server, 'listening')
  return server
}
