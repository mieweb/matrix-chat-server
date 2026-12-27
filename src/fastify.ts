import type { FastifyPluginAsync } from 'fastify'

/** Mount on the host's existing listener. Only pass Matrix credentials downstream. */
export function plugin(handle: (request: Request) => Promise<Response>): FastifyPluginAsync {
  return async (app) => {
    app.route({
      method: ['GET', 'POST', 'PUT', 'DELETE'],
      url: '/_matrix/client/*',
      bodyLimit: 65536,
      async handler(req, reply) {
        const controller = new AbortController()
        const abort = () => controller.abort()
        reply.raw.once('close', abort)
        try {
          const headers = new Headers()
          if (req.headers.authorization) headers.set('authorization', req.headers.authorization)
          if (req.headers['content-type']) headers.set('content-type', req.headers['content-type'])
          const request = new Request('http://local' + req.url, {
            method: req.method,
            headers,
            signal: controller.signal,
            body:
              req.method === 'GET' || req.method === 'HEAD' ? undefined : JSON.stringify(req.body),
          })
          const response = await handle(request)
          reply.code(response.status)
          response.headers.forEach((value, name) => reply.header(name, value))
          return reply.send(await response.text())
        } finally {
          reply.raw.off('close', abort)
        }
      },
    })
  }
}
