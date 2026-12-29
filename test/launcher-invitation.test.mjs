import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:https'
import test from 'node:test'
import { answerPath, receiveAnswer, sendAnswer } from '../cli/invitation.mjs'
import { credentials } from '../cli/network.mjs'
import { pairingCodes } from '../cli/peer-code.mjs'
import { canonical, signature } from '../dist/federation/signing.js'
import { folder } from './launcher.mjs'

const address = '127.0.0.1'
const tls = (t) => credentials(folder(t), { address }).tls

test('a named invitation signs the room label and the receiver checks it before replying', (t) => {
  const tlsCert = tls(t).cert
  function participant(name, port) {
    const serverName = name + '.localhost'
    const signer = { keyId: 'ed25519:chat', privateKey: generateKeyPairSync('ed25519').privateKey }
    const endpoint = 'https://' + address + ':' + port
    const codes = pairingCodes({ serverName, tlsCert, endpoint, signer })
    return { codes, signer, actor: codes.local('@' + name + ':' + serverName) }
  }
  const alice = participant('alice', 8788)
  const bob = participant('bob', 8789)
  const id = '!' + 'a'.repeat(24) + ':alice.localhost'
  const { code, body } = alice.codes.offer(alice.actor, id, '設計')
  const answer = bob.codes.answer(bob.actor, code)
  assert.equal(answer.offer.roomName, '設計')
  assert.deepEqual(alice.codes.accept(body, answer.code), answer.body)
  assert.throws(() => alice.codes.accept({ ...body, roomName: 'Another' }, answer.code))
  const legacy = alice.codes.offer(alice.actor, id)
  assert.ok(!('roomName' in bob.codes.answer(bob.actor, legacy.code).offer))
  for (const roomName of ['', 'a\nb', 'a\u202eb', 'a\u2029b', 'x'.repeat(65), 42]) {
    const offer = { ...body, roomName }
    const packet = { body: offer, signature: signature(offer, alice.signer) }
    const signed = Buffer.from(canonical(packet)).toString('base64url')
    assert.throws(() => bob.codes.answer(bob.actor, signed))
  }
})

test('an invitation answer is sent only to the pinned HTTPS listener and never follows redirects', async (t) => {
  const host = tls(t)
  const other = tls(t)
  const requests = []
  let status = 204
  const server = createServer(host, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push([req.method, req.url, req.headers.authorization, req.headers.cookie, body])
    res.writeHead(status, { location: '/unexpected' }).end()
  })
  server.listen(0, address)
  await once(server, 'listening')
  t.after(() => server.close())
  const baseUrl = 'https://' + address + ':' + server.address().port
  const peer = { baseUrl, ca: host.cert, address }
  const code = 'signed_answer'
  for (const bad of [
    { ca: other.cert },
    { ca: other.cert + host.cert },
    { address: '127.0.0.2' },
    { baseUrl: baseUrl.replace('https:', 'http:') },
    { baseUrl: baseUrl.replace(address, 'peer.example') },
  ]) {
    await assert.rejects(sendAnswer({ ...peer, ...bad }, code), /Unable to deliver/)
  }
  assert.equal(requests.length, 0)
  await sendAnswer(peer, code)
  assert.deepEqual(requests, [['POST', answerPath, undefined, undefined, JSON.stringify({ code })]])
  for (status of [200, 307, 404]) await assert.rejects(sendAnswer(peer, code), /Unable to deliver/)
  assert.equal(requests.length, 4)
})

test('invalid envelopes and failed signature checks reveal no invitation state', async () => {
  const body = { code: 'answer' }
  function post(data, path = answerPath, method = 'POST', type = 'application/json') {
    return new Request('https://127.0.0.1' + path, {
      method,
      headers: { 'content-type': type },
      body: JSON.stringify(data),
    })
  }
  const accepted = []
  const accept = (code) => {
    accepted.push(code)
  }
  for (const req of [
    post(body, answerPath + '?'),
    post(body, answerPath, 'PUT'),
    post(body, answerPath, 'POST', 'text/plain'),
    post({ ...body, extra: true }),
    post({ code: 'invalid code' }),
    post({ code: 'x'.repeat(16385) }),
    post({ code: 'x'.repeat(65536) }),
  ]) {
    assert.equal((await receiveAnswer(req, accept)).status, 404)
  }
  assert.deepEqual(accepted, [])
  const response = await receiveAnswer(post(body), async () => {
    throw new Error('private')
  })
  assert.equal(response.status, 404)
  assert.equal(await response.text(), '')
  assert.equal((await receiveAnswer(post(body), accept)).status, 204)
  assert.deepEqual(accepted, [body.code])
})
