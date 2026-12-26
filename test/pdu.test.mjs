import assert from 'node:assert/strict'
import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import { clientEvent, countersignPdu, eventId, signPdu, verifyPdu } from '../dist/federation/pdu.js'
import { publicKey } from '../dist/federation/signing.js'

// Public fixture only. The expected values come from Synapse 1.167.1,
// add_hashes_and_signatures and make_event_from_dict with RoomVersions.V11.
const server = 'one.example'
const sender = '@alex:one.example'
const keyId = 'ed25519:fixture'
const key = { keyId, publicKey: 'A6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg' }
const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => i))
const signer = {
  keyId,
  privateKey: createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      d: seed.toString('base64url'),
      x: Buffer.from(key.publicKey, 'base64').toString('base64url'),
    },
  }),
}
const parent = '$' + 'A'.repeat(43)
const auth = '$' + 'B'.repeat(42) + 'Q'
const input = {
  room_id: '!pilot:one.example',
  sender,
  origin: server,
  origin_server_ts: 1700000000123,
  type: 'm.room.message',
  content: { body: 'Café ☕?', msgtype: 'm.text' },
  prev_events: [parent],
  auth_events: [auth],
  depth: 2,
}
const signed = signPdu(input, server, signer)
const other = { keyId, privateKey: generateKeyPairSync('ed25519').privateKey }

test('room v11 message matches an independent Synapse content hash, signature and reference hash', () => {
  assert.equal(publicKey(signer), key.publicKey)
  assert.equal(signed.hashes.sha256, 'VeodoRk5xHzSKq+61ibr07avSvrSfb2qyBo+2A1NlLk')
  assert.equal(
    signed.signatures[server][keyId],
    'cZmKq97yXQQ9J64xT3ZqWOCWsPS/GtFLFPITUMLa8kECB3SwnI/QSA46thWOwQDOEwPlrWyr6gKiSH5VHnezAg',
  )
  assert.equal(eventId(signed), '$GltWUII6U4unE_Rm6RSurGwD53W4RNjwrUfNb3VDZMY')
  assert.deepEqual(verifyPdu(signed, server, key), signed)
})

test('v11 redaction derives the same IDs as Synapse across state, redaction and reconfirmation events', () => {
  const vectors = [
    [
      {
        type: 'm.room.create',
        state_key: '',
        content: { room_version: '11', 'm.federate': true },
        prev_events: [],
        auth_events: [],
        depth: 1,
      },
      '$JbXbiQ7PGjjIUd22glZZbCEsKLHtY1Amp4Mdh7Ml5yw',
    ],
    [
      {
        type: 'm.room.member',
        state_key: sender,
        content: {
          membership: 'invite',
          displayname: 'Sam',
          third_party_invite: { signed: { mxid: sender }, display_name: 'Alex' },
        },
      },
      '$qSw6i7wGyOJt7i04NZUFToSkR-IR1rtNl1PyO-7Mnco',
    ],
    [
      {
        type: 'm.room.power_levels',
        state_key: '',
        content: {
          users: { [sender]: 100 },
          events: {},
          invite: 50,
          kick: 50,
          ban: 50,
          redact: 50,
          state_default: 50,
          users_default: 0,
          events_default: 0,
          historical: 100,
        },
      },
      '$fBxYJxzQ8uJs-_WiGshvrLOktJtxhzS3BTNRyosp2as',
    ],
    [
      {
        type: 'm.room.join_rules',
        state_key: '',
        content: { join_rule: 'invite', allow: [], other: 1 },
      },
      '$EJACQX_voG8AdVjPAcN5QkR92kcmSSNuSPdCWOCDTog',
    ],
    [
      {
        type: 'm.room.history_visibility',
        state_key: '',
        content: { history_visibility: 'shared', other: 1 },
      },
      '$GxNSSC7CzVFotMRH8fzSG3LbUvOMuHGFnUGUpWDXCKo',
    ],
    [
      { type: 'm.room.redaction', content: { redacts: parent, reason: 'test' } },
      '$xxgra3OV7t0q5pcdZpztCoNSs6zvNFjjfD6PzazEsuw',
    ],
    [
      {
        type: 'org.mieweb.superchat.reconfirm',
        content: { replies: [{ event_id: parent, revision_id: auth }] },
      },
      '$tEx31X7ezBlDgucNq95tdNWlfMwOw0Ily8AzgkWfxNc',
    ],
  ]
  for (const [fields, expected] of vectors) {
    const pdu = signPdu({ ...input, ...fields }, server, signer)
    assert.equal(eventId(pdu), expected, fields.type)
    assert.deepEqual(verifyPdu(pdu, server, key), pdu)
  }
})

test('a transaction signature alone cannot substitute for the event sender or authorize changed text', () => {
  const forbidden = { status: 403, errcode: 'M_FORBIDDEN' }
  const changed = { ...input, content: { ...input.content, body: 'Something different' } }
  const rehashed = signPdu(changed, server, signer)
  for (const bad of [
    { ...signed, content: changed.content },
    { ...rehashed, signatures: signed.signatures },
    { ...signed, sender: '@sam:one.example' },
    { ...signed, room_id: '!other:one.example' },
    { ...signed, origin_server_ts: 1 },
    { ...signed, prev_events: [auth] },
    { ...signed, auth_events: [parent] },
    { ...signed, signatures: {} },
    signPdu(input, server, other),
  ])
    assert.throws(() => verifyPdu(bad, server, key), forbidden)
  assert.throws(() => verifyPdu(signed, server, { ...key, keyId: 'ed25519:wrong' }), forbidden)
  assert.throws(() => signPdu({ ...input, sender: '@sam:two.example' }, server, signer), forbidden)
  const mislabeled = {
    ...signed,
    origin: 'two.example',
    signatures: { 'two.example': signed.signatures[server] },
  }
  assert.throws(() => verifyPdu(mislabeled, 'two.example', key), forbidden)
})

test('invite countersignatures keep the event ID stable and peer-supplied unsigned data stays out of client events', () => {
  const invite = signPdu(
    {
      ...input,
      type: 'm.room.member',
      state_key: '@sam:two.example',
      content: { membership: 'invite' },
    },
    server,
    signer,
  )
  const joined = countersignPdu(invite, 'two.example', other)
  assert.ok(joined.signatures['two.example'][keyId])
  assert.equal(eventId(invite), eventId(joined))
  const cosigner = { serverName: 'two.example', keyId, publicKey: publicKey(other) }
  assert.deepEqual(verifyPdu(joined, server, key, cosigner), joined)
  assert.throws(() => verifyPdu(invite, server, key, cosigner), { status: 403 })
  assert.throws(() => verifyPdu(joined, server, key, { ...cosigner, publicKey: key.publicKey }), {
    status: 403,
  })
  const clean = verifyPdu({ ...joined, unsigned: { redacted_because: {}, age: 42 } }, server, key)
  assert.deepEqual(clean, invite)
  const event = clientEvent(clean)
  assert.equal(event.event_id, eventId(invite))
  assert.equal(event.state_key, invite.state_key)
  for (const field of ['signatures', 'hashes', 'auth_events', 'depth', 'unsigned', 'origin'])
    assert.ok(!(field in event))
  event.content.membership = 'leave'
  assert.equal(invite.content.membership, 'invite')
})

test('reject unsupported versions, embedded event IDs, malformed links and oversized or noncanonical events', () => {
  for (const change of [
    { type: 'm.room.create', content: { room_version: '12' } },
    { event_id: parent },
    { state_key: null },
    { depth: -1 },
    { origin_server_ts: Number.MAX_SAFE_INTEGER },
    { auth_events: [auth, auth] },
    { prev_events: ['$invalid'] },
    {
      prev_events: Array.from(
        { length: 21 },
        (_, i) => '$' + Buffer.alloc(32, i).toString('base64url'),
      ),
    },
    {
      auth_events: Array.from(
        { length: 11 },
        (_, i) => '$' + Buffer.alloc(32, i).toString('base64url'),
      ),
    },
    { content: { body: 'é'.repeat(32768) } },
    { content: { invalid: 0.5 } },
  ]) {
    assert.throws(() => signPdu({ ...input, ...change }, server, signer), { status: 400 })
    assert.throws(() => verifyPdu({ ...signed, ...change }, server, key), { status: 400 })
  }
})
