import Fastify from 'fastify'
import { randomBytes } from 'node:crypto'
import { createMatrixServer, createMemoryStorage } from '@mieweb/matrix-chat-server'

// This local example stands in for a host's session lookup. Only the host may choose the user.
const app = Fastify()
const session = randomBytes(24).toString('hex')
const chat = createMatrixServer({
  serverName: 'hospital.example.org',
  storage: createMemoryStorage(),
  federation: false,
  identity: {
    authenticate: (value) => (value === session ? { id: 'alex' } : null),
    isActive: (id) => id === 'alex',
  },
})
app.get('/health', () => ({ ok: true }))
await app.register(chat.fastify())
await app.listen({ host: '127.0.0.1', port: Number(process.env.PORT ?? 3000) })
const credentials = await chat.exchange(session)
const response = await app.inject({
  method: 'GET',
  url: '/_matrix/client/v3/account/whoami',
  headers: { authorization: 'Bearer ' + credentials.access_token },
})
console.log(app.listeningOrigin, response.json().user_id)
