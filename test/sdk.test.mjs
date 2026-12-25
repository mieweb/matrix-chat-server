import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import test from 'node:test'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import Fastify from 'fastify'
import {
  AutoDiscovery,
  ClientEvent,
  Direction,
  MatrixClient,
  MemoryStore,
  Method,
  SyncState,
} from 'matrix-js-sdk'
import { silenceSdkLogs } from './sdk-logging.mjs'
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

function capturePaths(app, t) {
  t.after(silenceSdkLogs())
  const paths = new Set()
  app.addHook('onResponse', async (request, reply) => {
    const path = new URL(request.url, 'https://local').pathname
      .replace(/\/(rooms|join)\/[^/]+/, '/$1/{room}')
      .replace(
        /\/user\/[^/]+\/filter(\/[^/]+)?$/,
        (_, id) => '/user/{user}/filter' + (id ? '/{filter}' : ''),
      )
      .replace(/\/event\/[^/]+/, '/event/{event}')
      .replace(/\/send\/m\.room\.message\/[^/]+/, '/send/m.room.message/{txn}')
    paths.add(reply.statusCode + ' ' + request.method + ' ' + path)
  })
  t.after(() => t.diagnostic([...paths].sort().join('\n')))
  return paths
}

async function setup(t) {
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
  const app = Fastify({ https: httpsOptions(t), forceCloseConnections: true })
  t.after(() => app.close())
  const paths = capturePaths(app, t)
  app.get('/.well-known/matrix/client', async () => ({ 'm.homeserver': { base_url: origin } }))
  await app.register(chat.fastify())
  const origin = await app.listen({ host: serverName, port: 0 })
  const domain = new URL(origin).host
  const config = await AutoDiscovery.findClientConfig(domain)
  assert.equal(
    config['m.homeserver'].error,
    AutoDiscovery.ERROR_UNSUPPORTED_HOMESERVER_SPEC_VERSION,
  )
  const discovery = await AutoDiscovery.getRawClientConfig(domain)
  const baseUrl = discovery['m.homeserver']?.base_url
  assert.equal(baseUrl, origin)
  const guest = new MatrixClient({ baseUrl })
  assert.deepEqual((await guest.getVersions()).versions, [])
  assert.ok((await guest.loginFlows()).flows.some((flow) => flow.type === 'm.login.token'))

  async function device(account) {
    const token = randomUUID()
    tickets.set(token, { account })
    const result = await guest.loginRequest({ type: 'm.login.token', token })
    assert.equal(result.user_id, '@' + account + ':' + serverName)
    return (store) =>
      new MatrixClient({
        store,
        baseUrl,
        userId: result.user_id,
        deviceId: result.device_id,
        accessToken: result.access_token,
      })
  }
  return { alice: await device('alice'), sam: await device('sam'), paths }
}

test('matrix-js-sdk exchanges text and resumes each device over HTTPS', async (t) => {
  const { alice, sam, paths } = await setup(t)
  const host = alice()
  const invited = sam()
  const definition = { room: { timeline: { limit: 2 } } }
  const filter = await host.createFilter(definition)
  // A fresh SDK instance must read the account's filter from the server.
  const restored = await alice().getFilter(host.getSafeUserId(), filter.getFilterId(), false)
  assert.deepEqual(restored.getDefinition(), definition)
  assert.ok(paths.has('200 GET /_matrix/client/v3/user/{user}/filter/{filter}'))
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
})

// MemoryStore retains the rooms in this process but does not persist a cursor.
// Reuse its live position when restarting the same client with its rooms intact.
class ResumableStore extends MemoryStore {
  async getSavedSyncToken() {
    return this.getSyncToken()
  }
}

async function waitForSync(client, ready) {
  const signal = AbortSignal.timeout(5000)
  while (!ready()) {
    const [state] = await once(client, ClientEvent.Sync, { signal })
    assert.notEqual(state, SyncState.Error, 'SDK sync failed')
  }
}

test('matrix-js-sdk startClient follows an invite, a conversation and a reconnect', async (t) => {
  const { alice, sam, paths } = await setup(t)
  const host = alice(new MemoryStore())
  const guest = sam(new ResumableStore())
  let syncErrors = 0
  for (const client of [host, guest]) {
    client.on(ClientEvent.SyncUnexpectedError, () => syncErrors++)
  }
  try {
    await Promise.all([host.startClient(), guest.startClient()])
    const { room_id: room } = await host.createRoom({
      preset: 'private_chat',
      invite: [guest.getSafeUserId()],
    })
    await waitForSync(guest, () => guest.getRoom(room)?.getMyMembership() === 'invite')
    await guest.joinRoom(room)
    await waitForSync(guest, () => guest.getRoom(room)?.getMyMembership() === 'join')
    await waitForSync(
      host,
      () => host.getRoom(room)?.getMember(guest.getSafeUserId())?.membership === 'join',
    )

    async function send(sender, recipient, text) {
      const { event_id: id } = await sender.sendTextMessage(room, text)
      await waitForSync(recipient, () => recipient.getRoom(room)?.findEventById(id))
      const event = recipient.getRoom(room).findEventById(id)
      assert.equal(event.getSender(), sender.getSafeUserId())
      assert.equal(event.getContent().body, text)
      return id
    }
    const question = await send(host, guest, 'Coffee after standup?')
    await send(guest, host, 'Yes ☕')
    const cursor = guest.store.getSyncToken()
    assert.ok(cursor)
    guest.stopClient()
    const { event_id: missed } = await host.sendTextMessage(room, 'See you downstairs.')
    assert.ok(!guest.getRoom(room).findEventById(missed))

    const received = []
    guest.on(ClientEvent.Event, (event) => {
      if (event.getSender() === host.getSafeUserId() && event.getType() === 'm.room.message') {
        received.push(event.getId())
      }
    })
    await guest.startClient()
    await waitForSync(guest, () => guest.getRoom(room).findEventById(missed))
    assert.notEqual(guest.store.getSyncToken(), cursor)
    const next = await send(host, guest, 'I have a table.')
    assert.deepEqual(received, [missed, next])
    const timeline = guest.getRoom(room).getLiveTimeline().getEvents()
    for (const id of [question, missed, next]) {
      assert.equal(timeline.filter((event) => event.getId() === id).length, 1)
    }
    assert.equal(syncErrors, 0, 'SDK could not process a sync response')
    assert.ok(paths.has('200 GET /_matrix/client/v3/pushrules/'))
    assert.ok(paths.has('200 POST /_matrix/client/v3/user/{user}/filter'))
    assert.ok(paths.has('200 GET /_matrix/client/v3/capabilities'))
  } finally {
    guest.stopClient()
    host.stopClient()
  }
})
