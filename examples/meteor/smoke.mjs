import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const { ROOT_URL, MATRIX_TEST_USERS } = process.env
const accounts = JSON.parse(MATRIX_TEST_USERS)
const url = new URL(ROOT_URL)
assert.equal(url.hostname, '127.0.0.1')
const base = ROOT_URL + '/_matrix/client'
for (let attempt = 0; ; attempt++) {
  process.kill(Number(process.argv[2]), 0)
  try {
    const discovery = await fetch(base + '/versions', { signal: AbortSignal.timeout(1000) })
    if (discovery.ok && Array.isArray((await discovery.json()).versions)) break
  } catch {}
  if (attempt >= 180) throw new Error('Meteor did not become ready')
  await delay(500)
}

// Use a new DDP connection and a distinct account for each synthetic author.
async function signIn(username) {
  const { password } = accounts.find((account) => account.username === username)
  const ws = new WebSocket('ws://' + url.host + '/websocket')
  const timer = setTimeout(() => {
    throw new Error('DDP timed out')
  }, 20000)
  const send = (message) => ws.send(JSON.stringify(message))
  let sequence = 0
  // The smoke client sends one method at a time. Never print account or device tokens.
  function call(method, ...params) {
    const id = String(++sequence)
    return new Promise((resolve, reject) => {
      ws.onmessage = ({ data }) => {
        const frame = JSON.parse(data)
        if (frame.msg === 'ping') return send({ msg: 'pong', id: frame.id })
        if (frame.msg !== 'result' || frame.id !== id) return
        if (frame.error)
          reject(Object.assign(new Error(method + ' denied'), { status: frame.error.error }))
        else resolve(frame.result)
      }
      send({ msg: 'method', method, id, params })
    })
  }

  try {
    await new Promise((resolve, reject) => {
      ws.onerror = () => reject(new Error('DDP failed'))
      ws.onopen = () => send({ msg: 'connect', version: '1', support: ['1'] })
      ws.onmessage = ({ data }) => {
        if (JSON.parse(data).msg === 'connected') resolve()
      }
    })
    await assert.rejects(call('matrix.exchange', 'somebody-else'), { status: 401 })
    if (username === 'matrix-test')
      await assert.rejects(call('createUser', { username: 'outside' }), { status: 403 })
    const login = await call('login', {
      user: { username },
      password: {
        algorithm: 'sha-256',
        digest: createHash('sha256').update(password).digest('hex'),
      },
    })
    const session = await call('matrix.exchange', 'somebody-else')
    const localId = /^[a-z0-9._+-]+$/.test(login.id)
      ? login.id
      : '=' + Buffer.from(login.id).toString('hex')
    assert.equal(session.user_id, '@' + localId + ':hospital.example.org')
    await call('logout')
    await assert.rejects(call('matrix.exchange'), { status: 401 })
    return session
  } finally {
    clearTimeout(timer)
    ws.close()
  }
}

const session = await signIn('matrix-test')
const endpoint = base + '/v3/account/whoami'
assert.equal((await fetch(endpoint)).status, 401)
const headers = { authorization: 'Bearer ' + session.access_token }
async function request(method, path, body) {
  const response = await fetch(base + '/v3' + path, {
    method,
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal(response.status, 200, method + ' ' + path)
  return response.json()
}
assert.deepEqual(await request('GET', '/account/whoami'), {
  user_id: session.user_id,
  device_id: session.device_id,
})
const { room_id } = await request('POST', '/createRoom', { visibility: 'private' })
const room = '/rooms/' + encodeURIComponent(room_id)
const sendMessage = () =>
  request('PUT', room + '/send/m.room.message/test1', {
    msgtype: 'm.text',
    body: 'Coffee? ☕',
  })
const sent = await sendMessage()
assert.deepEqual(await sendMessage(), sent)
const { chunk } = await request('GET', room + '/messages?dir=b&limit=10')
const messages = chunk.filter((event) => event.type === 'm.room.message')
assert.equal(messages.length, 1)
assert.equal(messages[0].event_id, sent.event_id)
assert.equal(messages[0].sender, session.user_id)
assert.equal(messages[0].content.body, 'Coffee? ☕')
await request('POST', '/logout', {})
assert.equal((await fetch(endpoint, { headers })).status, 401)

console.log(
  'Meteor Accounts login, Matrix exchange, whoami, room, duplicate send, history and logout passed.',
)

if (process.env.SUPERCHAT_SAMPLES) {
  const { samples } = await import('./samples.mjs')
  const { replayArchive } = await import('./archive.mjs')
  assert.equal(samples.length, 5)
  const devices = new Map()
  const chat = {
    async exchange(actor) {
      if (!devices.has(actor)) devices.set(actor, await signIn(actor))
      return devices.get(actor)
    },
    handle(request) {
      const { pathname, search } = new URL(request.url)
      return fetch(ROOT_URL + pathname + search, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        duplex: 'half',
        redirect: 'error',
      })
    },
  }
  const summary = ({ messages }) =>
    messages.map(({ participantId, text, revisions, metadata }) => [
      participantId,
      text,
      revisions.map((entry) => entry.text),
      metadata.review,
    ])
  for (const sample of samples) {
    const first = await replayArchive(chat, sample)
    assert.deepEqual(first.archive, sample)
    const copy = await replayArchive(chat, JSON.stringify(first.archive))
    assert.deepEqual(copy.archive, sample)
    assert.notEqual(copy.roomId, first.roomId)
    const original = new Set(first.events.map((event) => event.event_id))
    assert.ok(copy.events.every((event) => !original.has(event.event_id)))
    assert.notEqual(copy.messages[0].time, first.messages[0].time)
    assert.deepEqual(summary(copy), summary(first))
    console.log('Meteor and MongoDB round trip passed —', sample.title)
  }
}
