import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import test from 'node:test'
import {
  createMatrixServer,
  createMemoryStorage,
  parseMxc,
  mxcDownloadPath,
} from '../dist/index.js'
import { projectTimeline } from '../dist/revisions.js'

const serverName = 'chat.example:8448'
const upload = '/_matrix/media/v3/upload'
const create = '/_matrix/media/v1/create'
const config = '/_matrix/client/v1/media/config'
const client = '/_matrix/client/v3/'
const limit = 256 * 1024

async function fixture(enabled = true) {
  const objects = new Map()
  const store = {
    async put(bytes) {
      const id = randomUUID()
      objects.set(id, await buffer(bytes))
      return id
    },
    async get(id) {
      return objects.has(id) ? Readable.from([objects.get(id)]) : null
    },
    async remove(id) {
      objects.delete(id)
    },
  }
  const identity = { authenticate: (id) => ({ id }), isActive: () => true, authorize: () => true }
  const options = {
    serverName,
    storage: createMemoryStorage(),
    identity,
    media: enabled ? { maxUploadSize: limit, store } : undefined,
  }
  let chat = createMatrixServer(options)
  const tokens = new Map()
  for (const user of ['alice', 'bob', 'eve'])
    tokens.set(user, (await chat.exchange(user)).access_token)
  function request(user, path, method = 'GET', body, headers = {}) {
    const authorization = user && { authorization: 'Bearer ' + tokens.get(user) }
    return chat.handle(
      new Request('http://localhost' + path, {
        method,
        body,
        headers: { ...headers, ...authorization },
        duplex: 'half',
      }),
    )
  }
  async function json(user, method, path, body, expected = 200) {
    const response = await request(user, client + path, method, JSON.stringify(body))
    const result = await response.json()
    assert.equal(response.status, expected, JSON.stringify(result))
    return result
  }
  return {
    request,
    json,
    store,
    objects,
    identity,
    restart: () => {
      chat = createMatrixServer(options)
    },
  }
}

test('MXC helpers keep opaque IDs on the local homeserver', () => {
  const uri = 'mxc://chat.example:8448/abc_-123'
  assert.deepEqual(parseMxc(uri), { serverName, mediaId: 'abc_-123' })
  assert.equal(
    mxcDownloadPath(uri),
    '/_matrix/client/v1/media/download/chat.example%3A8448/abc_-123',
  )
  for (const bad of [
    undefined,
    'https://remote.org/x',
    'mxc://other/..',
    'mxc://other/a%2Fb',
    'mxc://user@domain/file',
    uri + '?x',
    uri + '#x',
  ]) {
    assert.equal(parseMxc(bad), undefined)
    assert.throws(() => mxcDownloadPath(bad), TypeError)
  }
})

test('local media is opt-in and authenticated with ordinary host policy', async () => {
  const disabled = await fixture(false)
  assert.equal((await disabled.request('alice', config)).status, 404)
  const { room_id } = await disabled.json('alice', 'POST', 'createRoom', {})
  await disabled.json(
    'alice',
    'PUT',
    'rooms/' + room_id + '/send/m.room.message/1',
    { msgtype: 'm.image', body: 'photo', url: 'mxc://' + serverName + '/photo' },
    400,
  )
  const { request, identity } = await fixture()
  assert.equal((await request(null, upload, 'POST', 'private')).status, 401)
  assert.equal((await request(null, config)).status, 401)
  assert.deepEqual(await (await request('alice', config)).json(), { 'm.upload.size': limit })
  assert.equal((await request('alice', mxcDownloadPath('mxc://remote.example/opaque'))).status, 404)
  identity.authorize = (id, { path }) => id !== 'alice' || path[0] !== 'media'
  assert.equal((await request('alice', create, 'POST')).status, 403)
  assert.equal((await request('alice', upload, 'POST', 'private')).status, 403)
})

test('an attachment shares bytes only through a current, visible message from its uploader', async () => {
  const { request, json, restart, identity } = await fixture()
  const bytes = randomBytes(160000)
  const response = await request('alice', upload + '?filename=me%0A%22%2F.png', 'POST', bytes, {
    'content-type': 'image/png',
  })
  const { content_uri: url } = await response.json()
  const path = mxcDownloadPath(url)
  const get = (who, suffix = '') => request(who, path + suffix)
  assert.equal((await get('bob')).status, 404)
  const photo = await get('alice')
  assert.equal(photo.headers.get('content-type'), 'image/png')
  assert.equal(photo.headers.get('content-length'), '160000')
  assert.equal(photo.headers.get('content-disposition'), "inline; filename*=UTF-8''me___.png")
  assert.deepEqual(await buffer(photo.body), bytes)
  const { room_id } = await json('alice', 'POST', 'createRoom', { invite: ['@bob:' + serverName] })
  const room = 'rooms/' + room_id
  const send = (sender, data, code) =>
    json(sender, 'PUT', room + '/send/m.room.message/' + randomUUID(), data, code)
  const content = {
    msgtype: 'm.image',
    url,
    body: 'me.png',
    info: { size: bytes.length, mimetype: 'image/png' },
  }
  for (const bad of [
    'data:image/png;base64,YQ==',
    'mxc://remote.example/123',
    'https://example.org/x',
    undefined,
  ])
    await send('alice', { ...content, url: bad }, 400)
  await send('alice', { ...content, body: 'x'.repeat(65536) }, 413)
  await json('bob', 'POST', 'join/' + room_id, {})
  await send('bob', content)
  assert.equal((await get('bob')).status, 404)
  const { event_id } = await send('alice', content)
  await send(
    'alice',
    {
      msgtype: 'm.text',
      body: '* Replacement',
      'm.new_content': { msgtype: 'm.text', body: 'Replacement' },
      'm.relates_to': { rel_type: 'm.replace', event_id },
    },
    400,
  )
  restart()
  const event = await json('bob', 'GET', room + '/event/' + event_id)
  assert.deepEqual(event.content, content)
  assert.deepEqual(projectTimeline(room_id, [event])[0].metadata.media, {
    msgtype: 'm.image',
    url,
    info: content.info,
  })
  assert.equal((await get('eve')).status, 404)
  const download = await get('bob', '/another%20name.png')
  assert.equal(
    download.headers.get('content-disposition'),
    "inline; filename*=UTF-8''another%20name.png",
  )
  assert.deepEqual(await buffer(download.body), bytes)
  identity.authorize = (id, { path }) => id !== 'bob' || path.at(-1) !== 'messages'
  assert.equal((await get('bob')).status, 404)
  identity.authorize = () => true
  await json('alice', 'PUT', room + '/redact/' + event_id + '/redact', {})
  assert.equal((await get('bob')).status, 404)
  for (const msgtype of ['m.file', 'm.audio', 'm.video'])
    await send('alice', { ...content, msgtype })
  assert.equal((await get('bob')).status, 200)
  await json('bob', 'POST', room + '/leave', {})
  assert.equal((await get('bob')).status, 404)
})

test('reserved uploads are private, durable and single-use even across simultaneous PUTs', async () => {
  const { request, restart, objects } = await fixture()
  const reservation = await (await request('alice', create, 'POST')).json()
  assert.ok(reservation.unused_expires_at > Date.now())
  const { content_uri } = reservation
  const path = mxcDownloadPath(content_uri)
  const put = upload + '/' + content_uri.slice(6)
  restart()
  const pending = await request('alice', path)
  assert.equal(pending.status, 504)
  assert.equal((await pending.json()).errcode, 'M_NOT_YET_UPLOADED')
  assert.equal((await request('bob', put, 'PUT', 'other')).status, 403)
  assert.equal((await request('alice', put + 'missing', 'PUT', 'x')).status, 404)
  const results = await Promise.all(
    ['one', 'two'].map((body) => request('alice', put, 'PUT', body)),
  )
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409])
  assert.deepEqual(await results.find((r) => r.status === 200).json(), {})
  assert.equal(objects.size, 1)
  assert.equal(
    await (await request('alice', path)).text(),
    results[0].status === 200 ? 'one' : 'two',
  )
  assert.equal(
    (await (await request('alice', put, 'PUT', 'x')).json()).errcode,
    'M_CANNOT_OVERWRITE_MEDIA',
  )
})

test('count actual bytes, discard truncated streams and check authorization again before publishing', async () => {
  const { request, objects, identity } = await fixture()
  const post = (data, headers) => request('alice', upload, 'POST', data, headers)
  assert.equal((await post('bad', { 'content-length': '10' })).status, 400)
  assert.equal((await post('bad', { 'content-length': String(limit + 1) })).status, 413)
  assert.equal((await post(Readable.from([Buffer.alloc(limit), Buffer.of(1)]))).status, 413)
  assert.equal(objects.size, 0)
  const { content_uri } = await (await post('<html>', { 'content-type': 'text/html' })).json()
  const doc = await request('alice', mxcDownloadPath(content_uri))
  assert.match(doc.headers.get('content-disposition'), /^attachment/)
  assert.equal(doc.headers.get('x-content-type-options'), 'nosniff')
  async function* interrupted() {
    yield Buffer.from('payload')
    identity.isActive = () => false
  }
  assert.equal((await post(Readable.from(interrupted()))).status, 401)
  assert.equal(objects.size, 1)
})

test('rejected uploads cancel unread bytes and keep their Matrix error if cleanup fails', async () => {
  const { request } = await fixture()
  for (const [headers, status] of [
    [{}, 413],
    [{ 'content-length': '1' }, 400],
    [{ 'content-length': String(limit + 1) }, 413],
  ]) {
    let cancelled = 0
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.alloc(2))
        controller.enqueue(Buffer.alloc(limit))
      },
      cancel() {
        cancelled++
        throw Error('cleanup failed')
      },
    })
    const result = await request('alice', upload, 'POST', source, headers)
    assert.equal(result.status, status)
    assert.equal(cancelled, 1)
    assert.equal(source.locked, false)
  }
})
