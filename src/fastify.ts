// Keep the optional peer out of the root package's generated declarations.
// Only the HTTP features used by the adapter belong in this contract.
interface RouteRequest {
  method: string
  url: string
  headers: { authorization?: string | undefined; 'content-type'?: string | undefined }
  body: unknown
}

interface RouteReply {
  raw: {
    once(event: 'close', listener: () => void): unknown
    off(event: 'close', listener: () => void): unknown
  }
  code(status: number): unknown
  header(name: string, value: string): unknown
  send(body: string | Buffer): unknown
}

interface RouteHost {
  route(options: {
    method: ('GET' | 'POST' | 'PUT' | 'DELETE')[]
    url: string
    bodyLimit: number
    handler(request: RouteRequest, reply: RouteReply): Promise<unknown>
  }): unknown
}

export type FastifyPlugin = (app: RouteHost, options: Record<never, never>) => Promise<void>

/** Mount on the host's existing listener. Only pass Matrix credentials downstream. */
export function plugin(
  handle: (request: Request) => Promise<Response>,
  ready?: () => Promise<void>,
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
  }
}
