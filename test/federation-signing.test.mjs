import assert from 'node:assert/strict'
import { createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import test from 'node:test'
import {
  authenticate,
  authorization,
  publicKey,
  serverKeys,
  validPublicKey,
  verifyServerKeys,
} from '../dist/federation/signing.js'

const origin = 'alice.example:8448'
const destination = 'bob.example'
const signer = { keyId: 'ed25519:pilot_1', privateKey: generateKeyPairSync('ed25519').privateKey }
const key = publicKey(signer)
const lookup = (name, id) => (name === origin && id === signer.keyId ? key : undefined)
const request = {
  method: 'GET',
  uri: '/_matrix/federation/v1/query/profile?user_id=%40b%3Abob.example&field=displayname',
  destination,
}
const signed = authorization({ ...request, origin }, signer)
const denied = { status: 401, errcode: 'M_UNAUTHORIZED', message: 'Invalid federation credentials' }

test('server key documents publish a raw public key, bound to the provisioned identity and expiry', () => {
  const keys = serverKeys(origin, signer, 123456789)
  assert.deepEqual(Object.keys(keys.verify_keys), [signer.keyId])
  assert.equal(keys.verify_keys[signer.keyId].key, key)
  assert.match(key, /^[A-Za-z0-9+/]{43}$/)
  const bytes = Buffer.from(key, 'base64')
  assert.equal(bytes.length, 32)
  const identity = createPublicKey(signer.privateKey)
  assert.equal(bytes.toString('base64url'), identity.export({ format: 'jwk' }).x)
  const signedBytes = Buffer.from(
    `{"old_verify_keys":{},"server_name":"${origin}","valid_until_ts":123456789,"verify_keys":{"${signer.keyId}":{"key":"${key}"}}}`,
  )
  const signature = keys.signatures[origin][signer.keyId]
  assert.match(signature, /^[A-Za-z0-9+/]{86}$/)
  assert.ok(verify(null, signedBytes, identity, Buffer.from(signature, 'base64')))
  const check = (data, now = 0) => verifyServerKeys(data, origin, signer.keyId, key, now)
  assert.ok(check(keys))
  assert.ok(
    check({
      ...keys,
      unsigned: { age: 123 },
      signatures: { ...keys.signatures, 'extra.example': {} },
    }),
  )
  assert.equal(check(keys, 123456789), false)
  for (const bad of [
    null,
    {},
    { ...keys, server_name: destination },
    { ...keys, valid_until_ts: 123456790 },
    { ...keys, old_verify_keys: { 'ed25519:retired': { key } } },
    { ...keys, signatures: {} },
    { ...keys, signatures: { [origin]: { [signer.keyId]: signature + '==' } } },
    serverKeys(
      origin,
      { ...signer, privateKey: generateKeyPairSync('ed25519').privateKey },
      123456789,
    ),
  ])
    assert.equal(check(bad), false)
})

test('rejects invalid signing identities and non-canonical key encodings', () => {
  for (const keyId of ['ed25519:', 'ed25519:test-1', 'ed25519:key"', 'rsa:test', 'ed25519:test:2'])
    assert.throws(() => publicKey({ ...signer, keyId }))
  for (const privateKey of [
    generateKeyPairSync('x25519').privateKey,
    createPublicKey(signer.privateKey),
  ])
    assert.throws(() => authorization({ ...request, origin }, { ...signer, privateKey }))
  for (const invalid of [key + '=', key.slice(1), '!' + key.slice(1), key.slice(0, -1) + 'B', null])
    assert.equal(validPublicKey(invalid), false)
  assert.equal(validPublicKey(key), true)
})

test('verification binds the exact request target and local destination, even for legacy headers', () => {
  const bytes = Buffer.from(
    `{"destination":"${destination}","method":"GET","origin":"${origin}","uri":"${request.uri}"}`,
  )
  const signature = sign(null, bytes, signer.privateKey).toString('base64').replace(/=+$/, '')
  assert.equal(
    signed,
    `X-Matrix origin="${origin}",destination="${destination}",key="${signer.keyId}",sig="${signature}"`,
  )
  assert.equal(authenticate(signed, request, lookup), origin)
  const legacy = `x-matrix  KEY=${signer.keyId},\tSIG="${signature}", ignored="abc,def",Origin="alice\\.example:8448"`
  assert.equal(authenticate(legacy, request, lookup), origin)
  for (const change of [
    { method: 'PUT' },
    { uri: request.uri.replace('%3A', '%3a') },
    { uri: request.uri.split('?')[0] },
    { content: {} },
    { destination: 'other.example' },
  ])
    assert.throws(() => authenticate(legacy, { ...request, ...change }, lookup), denied)
})

test('PUT signs parsed content in Unicode code point order, including nested unsigned fields', () => {
  const content = {
    '😀': '猫',
    '\ue000': null,
    a: { unsigned: [true, 123], signatures: 'nested' },
    2: 'two',
    10: 'ten',
  }
  const put = { method: 'PUT', uri: '/_matrix/federation/v1/send/abc', destination, content }
  const header = authorization({ ...put, origin }, signer)
  const expected = `{"content":{"10":"ten","2":"two","a":{"signatures":"nested","unsigned":[true,123]},"\ue000":null,"😀":"猫"},"destination":"${destination}","method":"PUT","origin":"${origin}","uri":"${put.uri}"}`
  const sig = Buffer.from(/sig="([^"]+)"/.exec(header)[1], 'base64')
  assert.ok(verify(null, Buffer.from(expected), createPublicKey(signer.privateKey), sig))
  const reordered = Object.fromEntries(Object.entries(content).reverse())
  assert.equal(authenticate(header, { ...put, content: reordered }, lookup), origin)
  assert.throws(
    () => authenticate(header, { ...put, content: { ...content, a: {} } }, lookup),
    denied,
  )
  for (const bad of [-0, 0.5, 2 ** 53, NaN, '\ud800', undefined, new Date()])
    assert.throws(() => authorization({ ...put, origin, content: { bad } }, signer))
})

test('malformed or unauthorized signatures give the same error without reflecting credentials', () => {
  for (const header of [
    null,
    'Bearer secret',
    'X-Matrix ',
    signed + ',',
    signed + ',Origin="alice.example:8448"',
    signed + ',junk',
    signed + '\r\n',
    signed + ', bad="oops',
    signed.replace('destination="bob.example"', 'destination="other.example"'),
    signed.replace(signer.keyId, 'ed25519:unknown'),
    signed.replace(origin, 'unapproved.example'),
    signed.replace(/sig="./, 'sig="!'),
    signed.replace(/"$/, '=="'),
  ])
    assert.throws(() => authenticate(header, request, lookup), denied)
  assert.throws(
    () =>
      authenticate(signed, request, () => {
        throw Error('credential detail')
      }),
    denied,
  )
  assert.throws(() => authorization({ ...request, origin: 'malicious",sig="secret' }, signer))
})
