import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID, X509Certificate } from 'node:crypto'
import test from 'node:test'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import Fastify from 'fastify'
import { AutoDiscovery, MatrixClient, Direction, Method } from 'matrix-js-sdk'
import { createMatrixServer, createMemoryStorage } from '../dist/index.js'

// Trust only this test's short-lived loopback certificate in this test worker.
// Both PEM blocks stay in memory. TLS still checks the issuer and address.
function httpsOptions(t) {
  const key = execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-keyout',
      '-',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  )
  const cert = new X509Certificate(key).toString()
  const original = getCACertificates()
  setDefaultCACertificates([cert])
  t.after(() => setDefaultCACertificates(original))
  return { key, cert }
}

// Avoid SDK debug logs. Record only response codes, methods and normalized paths.
const logger = {
  getChild() {
    return this
  },
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
}
function capturePaths(app, t) {
  const paths = new Set()
  app.addHook('onResponse', async (request, reply) => {
    const path = new URL(request.url, 'https://local').pathname
      .replace(/\/(rooms|join)\/[^/]+/, '/$1/{room}')
      .replace(/\/event\/[^/]+/, '/event/{event}')
      .replace(/\/send\/m\.room\.message\/[^/]+/, '/send/m.room.message/{txn}')
    paths.add(reply.statusCode + ' ' + request.method + ' ' + path)
  })
  t.after(() => t.diagnostic([...paths].sort().join('\n')))
}

test('matrix-js-sdk exchanges text and resumes each device over HTTPS', async (t) => {
  const tickets = new Map()
  const serverName = '127.0.0.1'
  const chat = createMatrixServer({
    serverName,
    storage: createMemoryStorage(),
    federation: false,
    identity: {
      consumeLoginToken(ticket) {
        const session = tickets.get(ticket)
        tickets.delete(ticket)
        return session ?? null
      },
      authenticate: (session) => ({ id: session.account }),
      isActive: (id) => ['alice', 'sam'].includes(id),
    },
  })
  const app = Fastify({ https: httpsOptions(t) })
  t.after(() => app.close())
  capturePaths(app, t)
  app.get('/.well-known/matrix/client', async () => ({ 'm.homeserver': { base_url: origin } }))
  await app.register(chat.fastify())
  const origin = await app.listen({ host: serverName, port: 0 })
  const discovery = await AutoDiscovery.getRawClientConfig(new URL(origin).host)
  const baseUrl = discovery['m.homeserver']?.base_url
  assert.equal(baseUrl, origin)
  const guest = new MatrixClient({ baseUrl, logger })
  assert.deepEqual((await guest.getVersions()).versions, [])
  assert.ok((await guest.loginFlows()).flows.some((flow) => flow.type === 'm.login.token'))

  async function device(account) {
    const token = randomUUID()
    tickets.set(token, { account })
    const result = await guest.loginRequest({ type: 'm.login.token', token })
    assert.equal(result.user_id, '@' + account + ':' + serverName)
    return () =>
      new MatrixClient({
        baseUrl,
        logger,
        userId: result.user_id,
        deviceId: result.device_id,
        accessToken: result.access_token,
      })
  }
  const alice = await device('alice')
  const sam = await device('sam')
  const host = alice()
  const invited = sam()
  const { room_id: room } = await host.createRoom({
    preset: 'private_chat',
    invite: [invited.getSafeUserId()],
  })
  const sync = (client, since) =>
    client.http.authedRequest(Method.Get, '/sync', since ? { since } : {})
  assert.ok((await sync(invited)).rooms.invite[room])
  await invited.joinRoom(room)
  assert.deepEqual((await invited.getJoinedRooms()).joined_rooms, [room])

  async function exchange(sender, recipient, body) {
    const { next_batch } = await sync(recipient())
    const { event_id } = await sender.sendTextMessage(room, body)
    // Reconnect with the same device and saved cursor but a fresh SDK instance.
    const resumed = recipient()
    const update = await sync(resumed, next_batch)
    const events = update.rooms.join[room].timeline.events
    assert.deepEqual(
      events.map((e) => e.event_id),
      [event_id],
    )
    assert.equal(events[0].sender, sender.getSafeUserId())
    assert.equal(events[0].content.body, body)
    assert.deepEqual(await resumed.fetchRoomEvent(room, event_id), events[0])
    const history = await resumed.createMessagesRequest(room, null, 1, Direction.Backward)
    assert.deepEqual(history.chunk, events)
    assert.ok(!(await sync(resumed, update.next_batch)).rooms.join[room])
  }
  await exchange(host, sam, 'Coffee after standup?')
  await exchange(invited, alice, 'Yes ☕')

  // Record a concrete missing startup prerequisite for a full background client.
  await assert.rejects(host.getPushRules(), { httpStatus: 404, errcode: 'M_UNRECOGNIZED' })
})
