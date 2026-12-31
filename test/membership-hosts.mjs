import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { createMatrixServer, createMemoryStorage, federationPublicKey } from '../dist/index.js'
import { plugin } from '../dist/fastify.js'
import { authorization } from '../dist/federation/signing.js'

function tls(t) {
  const dir = mkdtempSync(join(tmpdir(), 'membership-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
    ],
    { cwd: dir, stdio: 'ignore' },
  )
  return {
    key: readFileSync(join(dir, 'key.pem')),
    cert: readFileSync(join(dir, 'cert.pem'), 'utf8'),
  }
}

// Independent signing identities, listeners and stores. The fourth host
// trusts the other three, but nobody trusts it.
export async function membershipHosts(t) {
  const https = tls(t)
  const hosts = []
  for (const id of ['alice', 'sam', 'jordan', 'outsider']) {
    const app = Fastify({ https })
    t.after(() => app.close())
    const serverName = id + '.test'
    const user = '@' + id + ':' + serverName
    const signer = { keyId: 'ed25519:test', privateKey: generateKeyPairSync('ed25519').privateKey }
    const h = { serverName, id, user, signer, storage: createMemoryStorage(), app }
    h.paths = []
    app.addHook('onSend', async (request, reply, body) => {
      h.paths.push(request.url)
      if (h.drop && request.url.includes(h.drop) && reply.statusCode === 200) {
        h.drop = undefined
        reply.code(503)
      }
      return body
    })
    // Reserve a real listener before defining the mutually pinned peers.
    await app.register(
      plugin(
        (request) => h.chat.handle(request),
        async () => {},
      ),
    )
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 })
    h.pin = {
      serverName,
      keyId: signer.keyId,
      publicKey: federationPublicKey(signer),
      baseUrl,
      address: '127.0.0.1',
      ca: https.cert,
    }
    hosts.push(h)
  }
  for (const h of hosts) {
    const { app, signer, user, id, serverName, storage } = h
    h.start = (enabled = true) => {
      const peers = hosts
        .filter((other) => other !== h && other.id !== 'outsider')
        .map((other) => other.pin)
      h.chat = createMatrixServer({
        serverName,
        storage,
        push: h.push,
        identity: {
          authenticate: (id) => ({ id }),
          isActive: (name) => [id, 'other'].includes(name) && !h.retired,
          authorize: () => !h.denied,
        },
        federation: { signer, peers, rooms: true, dynamicMembership: enabled },
      })
      h.api = h.chat.federation.rooms.membership
    }
    h.start()
    const { access_token } = await h.chat.exchange(id)
    h.request = async (path, method = 'GET', payload, status = 200) => {
      const res = await app.inject({
        method,
        url: '/_matrix/client/v3/' + path,
        payload,
        headers: { authorization: 'Bearer ' + access_token },
      })
      assert.equal(res.statusCode, status, user + ' ' + path + ' ' + res.body.slice(0, 100))
      return res.json()
    }
    h.signed = async (dest, uri, content, status = 200) => {
      const method = content ? 'PUT' : 'GET'
      const header = authorization(
        { origin: serverName, destination: dest.serverName, method, uri, content },
        signer,
      )
      const res = await dest.app.inject({
        method,
        url: uri,
        payload: content,
        headers: { authorization: header },
      })
      assert.equal(res.statusCode, status, uri + ' ' + res.body.slice(0, 100))
      return res.json()
    }
    h.room = async (roomId) =>
      JSON.parse((await storage.read(serverName + '/rooms')).data).rooms.find(
        (r) => r.id === roomId,
      )
    h.flush = (dest) => h.chat.federation.flush(dest.serverName)
  }
  return hosts
}
