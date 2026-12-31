import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, isAbsolute } from 'node:path'
import Fastify from 'fastify'
import { createMatrixServer, createMemoryStorage } from '@mieweb/matrix-chat-server'
import { seedRooms, fixtureIdentity } from './fixtures.mjs'

const ui = process.env.MIEWEB_UI_PATH
if (!ui || !isAbsolute(ui))
  throw new Error('Set MIEWEB_UI_PATH to a trusted, built mieweb/ui checkout')
const requireUI = createRequire(join(ui, 'package.json'))
const { build } = await import(pathToFileURL(requireUI.resolve('vite')))
const { samples } = await import(pathToFileURL(join(ui, 'examples/superchat-lab/samples.mjs')))
const identity = fixtureIdentity(samples)
const serverName = 'demo.test'

export async function start({ port = Number(process.env.PORT ?? 4178), authorize } = {}) {
  const chat = createMatrixServer({
    serverName,
    storage: createMemoryStorage(),
    federation: false,
    identity: { ...identity, authorize },
  })
  const app = Fastify()
  const host = '127.0.0.1'
  app.addHook('onRequest', async ({ headers }, reply) => {
    if (
      headers.host !== host + ':' + app.server.address().port ||
      (headers.origin && headers.origin !== app.listeningOrigin) ||
      (headers['sec-fetch-site'] && !['same-origin', 'none'].includes(headers['sec-fetch-site']))
    ) {
      return reply.code(403).send({ error: 'Loopback demo only' })
    }
    reply.header('cache-control', 'no-store')
    reply.header(
      'content-security-policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'",
    )
  })
  await app.register(chat.fastify())

  // Build from the host checkout without serving its filesystem or writing a bundle.
  const assets = await build({
    root: import.meta.dirname,
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    resolve: {
      alias: {
        '@panel': join(ui, 'dist/components/SuperChat/index.js'),
        '@mieweb/matrix-chat-server/preview-link': fileURLToPath(
          import.meta.resolve('@mieweb/matrix-chat-server/preview-link'),
        ),
        '@mieweb/matrix-chat-server/revisions': fileURLToPath(
          import.meta.resolve('@mieweb/matrix-chat-server/revisions'),
        ),
        react: join(ui, 'node_modules/react'),
        'react-dom': join(ui, 'node_modules/react-dom'),
        'lucide-react': join(ui, 'node_modules/lucide-react'),
      },
    },
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      write: false,
      lib: {
        entry: join(import.meta.dirname, 'main.jsx'),
        formats: ['es'],
        fileName: () => 'panel.js',
      },
    },
  })
  for (const file of [assets].flat().flatMap((result) => result.output)) {
    if (file.type === 'chunk')
      app.get('/' + file.fileName, (_, reply) => reply.type('text/javascript').send(file.code))
  }
  const styles = await readFile(join(ui, 'dist/styles.css'), 'utf8')
  const local = await readFile(new URL('style.css', import.meta.url), 'utf8')
  app.get('/panel.css', (_, reply) => reply.type('text/css').send(styles + '\n' + local))
  app.get('/', (_, reply) =>
    reply.type('text/html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SuperChat · Matrix</title><link rel="icon" href="data:,"><link rel="stylesheet" href="/panel.css">
</head><body><div id="root"></div><script type="module" src="/panel.js"></script></body></html>`),
  )

  const rooms = await seedRooms(chat, serverName, samples)

  // Synthetic role switching is confined to this process. Never expose this as a login service.
  app.get('/demo', async () => ({ rooms, serverName }))
  app.post('/demo/session', async (req, reply) => {
    if (!identity.isActive(req.body?.actor)) return reply.code(403).send({})
    return chat.exchange(req.body.actor)
  })
  await app.listen({ host, port })
  return app
}

if (import.meta.main) console.log('Synthetic SuperChat demo at ' + (await start()).listeningOrigin)
