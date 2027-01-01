import { Readable } from 'node:stream'

const mediaHeaders = [
  'authorization',
  'content-type',
  'content-length',
  'range',
  'if-range',
] as const

// Keep the optional peer out of the root package's generated declarations.
// Only the HTTP features used by the adapter belong in this contract.
interface RouteRequest {
  method: string
  url: string
  headers: Partial<Record<(typeof mediaHeaders)[number], string | undefined>>
  body: unknown
}

interface RouteReply {
  raw: {
    once(event: 'close', listener: () => void): unknown
    off(event: 'close', listener: () => void): unknown
  }
  code(status: number): unknown
  header(name: string, value: string): unknown
  send(body: string | Buffer | Response): unknown
}

interface Router {
  route(options: {
    method: ('GET' | 'POST' | 'PUT' | 'DELETE')[]
    url: string
    bodyLimit?: number
    handler(request: RouteRequest, reply: RouteReply): Promise<unknown>
  }): unknown
}

interface MediaHost extends Router {
  removeAllContentTypeParsers(): void
  addContentTypeParser(
    type: string,
    parse: (request: unknown, stream: unknown) => Promise<unknown>,
  ): void
}

interface RouteHost extends Router {
  register(plugin: (app: MediaHost) => Promise<void>): unknown
}

export type FastifyPlugin = (app: RouteHost, options: Record<never, never>) => Promise<void>

const mediaRoutes = [
  ['POST', '/_matrix/media/v1/create'],
  ['POST', '/_matrix/media/v3/upload'],
  ['PUT', '/_matrix/media/v3/upload/*'],
  ['GET', '/_matrix/client/v1/media/config'],
  ['GET', '/_matrix/client/v1/media/download/*'],
] as const

/** Mount on the host's existing listener. Only pass Matrix credentials downstream. */
export function plugin(
  handle: (request: Request) => Promise<Response>,
  ready?: () => Promise<void>,
  mediaEnabled = false,
): FastifyPlugin {
  return async (app) => {
    await ready?.()
    const routes = ['/_matrix/client/*']
    if (ready) routes.push('/_matrix/key/*', '/_matrix/federation/*')
    for (const url of routes)
      app.route({
        method: ['GET', 'POST', 'PUT', 'DELETE'],
        url,
        bodyLimit: 65536,
        async handler(req, reply) {
          const controller = new AbortController()
          const abort = () => controller.abort()
          reply.raw.once('close', abort)
          try {
            const headers = new Headers()
            if (req.headers.authorization) headers.set('authorization', req.headers.authorization)
            if (req.headers['content-type'])
              headers.set('content-type', req.headers['content-type'])
            const request = new Request('http://local' + req.url, {
              method: req.method,
              headers,
              signal: controller.signal,
              body:
                req.method === 'GET' || req.method === 'HEAD'
                  ? undefined
                  : JSON.stringify(req.body),
            })
            // Matrix signatures cover the exact request target. Never authenticate
            // a path after the URL parser has normalized its bytes.
            if (url === '/_matrix/federation/*' && request.url !== 'http://local' + req.url) {
              reply.code(400)
              return reply.send('Invalid request path')
            }
            const response = await handle(request)
            reply.code(response.status)
            response.headers.forEach((value, name) => reply.header(name, value))
            return reply.send(Buffer.from(await response.arrayBuffer()))
          } finally {
            reply.raw.off('close', abort)
          }
        },
      })
    if (!mediaEnabled) return
    // Isolate raw uploads from the host's parsers and the Matrix JSON limit.
    // The media handler enforces its own byte limit as it reads the stream.
    app.register(async (media) => {
      media.removeAllContentTypeParsers()
      media.addContentTypeParser('*', async (_, stream) => stream)
      for (const [method, url] of mediaRoutes)
        media.route({
          method: [method],
          url,
          async handler(req, reply) {
            const controller = new AbortController()
            reply.raw.once('close', () => controller.abort())
            const headers = new Headers()
            for (const name of mediaHeaders) {
              const value = req.headers[name]
              if (value) headers.set(name, value)
            }
            // Cancelling the Web body must leave the socket writable for a 4xx.
            const stream = req.body instanceof Readable ? req.body : undefined
            const init = {
              method: req.method,
              headers,
              signal: controller.signal,
              body: (stream?.iterator({ destroyOnReturn: false }) ??
                req.body ??
                null) as BodyInit | null,
              duplex: 'half',
            }
            // Fastify streams the Web Response, including status and range headers.
            const response = await handle(new Request('http://local' + req.url, init))
            // Drain the Node transport independently of the cancelled Web stream.
            // Closing the socket now can reset a client still writing its last chunk.
            if (stream && !stream.readableEnded) stream.resume()
            return reply.send(response)
          },
        })
    })
  }
}
