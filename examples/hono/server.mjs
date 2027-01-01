import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { createMatrixServer, createSQLiteStorage, MatrixError } from '@mieweb/matrix-chat-server'

// Register after the host's session middleware. The host owns the connection.
export function mountMatrix(app, { db, serverName, identity, media }) {
  const chat = createMatrixServer({
    serverName,
    identity,
    storage: createSQLiteStorage(db),
    federation: false,
    media,
  })
  app.post('/chat/session', async (c) => {
    c.header('Cache-Control', 'no-store')
    const session = c.get('session')
    if (session == null) return c.json({ error: 'Sign in to the host' }, 401)
    try {
      return c.json(await chat.exchange(session))
    } catch (error) {
      if (error instanceof MatrixError && error.status === 401)
        return c.json({ error: 'Session unavailable' }, 401)
      return c.json({ error: 'Session exchange failed' }, 503)
    }
  })
  app.all('/_matrix/client/*', (c) => chat.handle(c.req.raw))
  if (media) app.all('/_matrix/media/*', (c) => chat.handle(c.req.raw))
  return chat
}

// Run one synthetic exchange through Hono without opening a second listener.
if (import.meta.main) {
  if (!process.argv[2]) throw new Error('Pass a path for the SQLite file')
  const db = new DatabaseSync(process.argv[2])
  try {
    const app = new Hono()
    app.get('/health', (c) => c.json({ ok: true }))
    const token = randomUUID()
    const account = { id: 'alice' }
    app.use('/chat/session', async (c, next) => {
      if (c.req.header('authorization') === 'Bearer ' + token) c.set('session', account)
      await next()
    })
    mountMatrix(app, {
      db,
      serverName: 'hospital.example.org',
      identity: {
        authenticate: (session) => (session === account ? account : null),
        isActive: (id) => id === account.id,
      },
    })
    const login = await app.request('/chat/session', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
    })
    if (!login.ok) throw new Error('Host exchange failed')
    const { access_token } = await login.json()
    const me = await app.request('/_matrix/client/v3/account/whoami', {
      headers: { authorization: 'Bearer ' + access_token },
    })
    if (!me.ok) throw new Error('Matrix session failed')
    console.log((await me.json()).user_id)
  } finally {
    db.close()
  }
}
