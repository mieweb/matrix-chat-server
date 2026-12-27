import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import dns from 'node:dns'
import { once } from 'node:events'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { federationEndpoint } from '../dist/federation/network-policy.js'
import { publicKey, serverKeys } from '../dist/federation/signing.js'
import { connection, serverKeyPath } from '../dist/federation/transport.js'

const origin = 'https://federation.test'
const signer = () => ({
  keyId: 'ed25519:current',
  privateKey: generateKeyPairSync('ed25519').privateKey,
})
const literal = (ip) => 'https://' + (isIP(ip) === 6 ? '[' + ip + ']' : ip)

test('only an explicit matching socket address enables a private peer', () => {
  for (const ip of ['127.0.0.1', '10.0.0.3', '172.25.1.1', '192.168.0.1', '::1', 'fd11::2']) {
    assert.throws(() => federationEndpoint(literal(ip)))
    assert.doesNotThrow(() => federationEndpoint(literal(ip), ip))
    assert.doesNotThrow(() => federationEndpoint(origin, ip))
    assert.throws(() => federationEndpoint(literal(ip), '10.0.0.2'))
  }
  for (const ip of [
    '0.0.0.0',
    '168.63.129.16',
    '169.254.169.254',
    '100.100.100.200',
    '192.0.0.8',
    '192.0.2.9',
    '198.18.1.1',
    '198.51.100.6',
    '203.0.113.8',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::ffff:7f00:1',
    '::ffff:10.1.1.1',
    'fe80::1',
    'ff02::1',
    '64:ff9b::7f00:1',
    '2001:db8::1',
    '2002::1',
    '3fff::1',
  ]) {
    assert.throws(() => federationEndpoint(literal(ip)), ip)
    assert.throws(() => federationEndpoint(origin, ip), ip)
  }
  for (const ip of ['10.0.0.0/8', '127.1', '::1%lo', 'not-an-ip', null, true])
    assert.throws(() => federationEndpoint(origin, ip))
})

test('ambiguous or noncanonical origins are refused without reflecting their contents', () => {
  for (const value of [
    'http://peer.test',
    'https://peer.test:0',
    'https://peer.test/#',
    'https://peer.test?',
    'https://@peer.test',
    'https://user:secret@peer.test',
    'https://peer.test/abc/..',
    'https://127.1',
    'https://2130706433',
    'https://127.0.0.01',
    'https://%70eer.test',
    'https://secret:bad port',
    'https://peer.test\\',
    'https://peer.test.',
    'https://peer.local',
    'https://metadata.internal',
    'https://localhost',
  ]) {
    assert.throws(
      () => federationEndpoint(value),
      (error) => !error.message.includes('secret'),
      value,
    )
  }
  assert.doesNotThrow(() => federationEndpoint(origin + ':443/'))
})

test('each socket checks all DNS answers, including fallback addresses after a DNS change', async (t) => {
  const { lookup } = federationEndpoint(origin)
  const rows = (ips) => ips.map((address) => ({ address, family: isIP(address) }))
  const global = rows(['2606:4700:4700::1111', '1.1.1.1'])
  let answers = global
  const dnsLookup = t.mock.method(dns, 'lookup', (host, options, callback) => {
    assert.equal(host, 'federation.test')
    assert.equal(options.all, true)
    callback(null, answers)
  })
  const query = (all = true) =>
    new Promise((resolve, reject) => {
      lookup('federation.test', { all }, (error, address, family) => {
        if (error) reject(error)
        else resolve(all ? address : { address, family })
      })
    })
  assert.deepEqual(await query(), global)
  assert.deepEqual(await query(false), global[0])
  for (const invalid of [
    [],
    rows(['127.0.0.1']),
    rows(['8.8.8.8', 'fc00::3']),
    rows(['169.254.169.254', '1.1.1.1']),
    [{ address: '10.1.1.1', family: 6 }],
  ]) {
    answers = invalid
    await assert.rejects(query())
  }
  assert.equal(dnsLookup.mock.callCount(), 7)
})

test('pinned HTTPS preserves host verification, requires the expected CA and never follows redirects', async (t) => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'native-tls-'))
  t.after(() => dir.remove())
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
      '/CN=federation.test',
      '-addext',
      'subjectAltName=DNS:federation.test',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
    ],
    { cwd: dir.path, stdio: 'ignore' },
  )
  const ca = readFileSync(join(dir.path, 'cert.pem'), 'utf8')
  const local = signer()
  const remote = signer()
  const serverName = 'remote.test'
  const seen = []
  const server = createServer(
    { cert: ca, key: readFileSync(join(dir.path, 'key.pem')) },
    (req, res) => {
      seen.push([req.url, req.socket.servername, !!req.headers.authorization])
      if (req.url === serverKeyPath)
        return res.end(JSON.stringify(serverKeys(serverName, remote, Date.now() + 60000)))
      res.writeHead(307, { location: serverKeyPath }).end()
    },
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const port = server.address().port
  const pin = {
    serverName,
    publicKey: publicKey(remote),
    keyId: remote.keyId,
    ca,
    baseUrl: origin + ':' + port,
    address: '127.0.0.1',
  }
  const connect = (change = {}) => connection('local.test', local, { ...pin, ...change })
  const dnsLookup = t.mock.method(dns, 'lookup', (_host, _options, done) =>
    process.nextTick(done, null, [{ address: '127.0.0.1', family: 4 }]),
  )
  const refused = { status: 502, message: 'Federation peer unavailable' }
  await assert.rejects(connect({ ca: undefined }).verifyPeer(), refused)
  await assert.rejects(connect({ baseUrl: 'https://another.test:' + port }).verifyPeer(), refused)
  assert.deepEqual(seen, [])
  const path = '/_matrix/federation/v1/version'
  await assert.rejects(connect().signed(path), refused)
  assert.deepEqual(seen, [
    [serverKeyPath, 'federation.test', false],
    [path, 'federation.test', true],
  ])
  assert.equal(dnsLookup.mock.callCount(), 0)
  await assert.rejects(connect({ address: undefined }).verifyPeer(), refused)
  assert.equal(dnsLookup.mock.callCount(), 1)
  assert.equal(seen.length, 2)
})
