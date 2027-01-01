import { pipeline } from 'node:stream/promises'

// Install before any JSON or multipart parser. Connect strips the mounted prefix.
export function mountMatrix(handlers, handle, { media }) {
  const paths = ['/_matrix/client']
  if (media) paths.push('/_matrix/media')
  for (const prefix of paths)
    handlers.use(prefix, async (req, res) => {
      const controller = new AbortController()
      res.once('close', () => controller.abort())
      const headers = new Headers()
      for (const name of ['authorization', 'content-type', 'content-length', 'range', 'if-range']) {
        if (req.headers[name]) headers.set(name, req.headers[name])
      }
      const response = await handle(
        new Request('http://localhost' + prefix + req.url, {
          method: req.method,
          headers,
          signal: controller.signal,
          // Keep the socket writable if a rejected upload cancels its Web body.
          body: ['GET', 'HEAD'].includes(req.method)
            ? undefined
            : req.iterator({ destroyOnReturn: false }),
          duplex: 'half',
        }),
      )
      if (!req.complete && !req.readableEnded) req.resume()
      res.writeHead(response.status, Object.fromEntries(response.headers))
      if (!response.body) return res.end()
      try {
        await pipeline(response.body, res)
      } catch (error) {
        if (!controller.signal.aborted) throw error
      }
    })
}
