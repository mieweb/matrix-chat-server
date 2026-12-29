import { label, UserError } from './profile.mjs'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { privateAddress } from './network.mjs'
import { canonical, publicKey, signature, verified } from '../dist/federation/signing.js'
import { userParts } from '../dist/federation/devices.js'
import { assertServerName } from '../dist/server-name.js'

const protocol = 'org.mieweb.matrix-chat.pair/1'
const lifetime = 5 * 60_000
const digest = (value) => createHash('sha256').update(canonical(value)).digest('hex')
const display = (value) => digest(value).slice(0, 32).match(/.{4}/g).join('-')

export function isPairingCode(value) {
  return typeof value === 'string' && value.length <= 16384 && /^[\w-]+$/.test(value)
}

function check(ok) {
  if (!ok) throw new UserError('Invalid, expired or incompatible pairing code')
}

function checkRoomName(value) {
  if (value !== undefined)
    check(label(value, 'room name') === value && !/[\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value))
}

// The pasted codes carry pins, never a Matrix access token or a private key.
// Only literal LAN IPv4 addresses are supported. A loopback test cannot import
// a LAN endpoint or persuade a LAN installation to dial its own loopback.
function pin(actor, loopback) {
  const { serverName, userId, endpoint, certificate, name, key } = actor
  assertServerName(serverName)
  const url = new URL(endpoint)
  const ip = url.hostname
  check(
    url.protocol === 'https:' &&
      endpoint === url.origin &&
      url.port !== '0' &&
      (loopback ? ip === '127.0.0.1' : privateAddress(ip)) &&
      userParts(userId).server === serverName &&
      typeof name === 'string' &&
      name.trim() &&
      Buffer.byteLength(name) <= 255 &&
      !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(name),
  )
  const cert = new X509Certificate(Buffer.from(certificate, 'base64url'))
  check(
    cert.raw.toString('base64url') === certificate &&
      !cert.ca &&
      cert.checkIP(ip) === ip &&
      cert.verify(cert.publicKey) &&
      cert.validFromDate.getTime() <= Date.now() &&
      Date.now() < cert.validToDate.getTime(),
  )
  return {
    serverName,
    publicKey: key,
    keyId: 'ed25519:chat',
    baseUrl: endpoint,
    address: ip,
    ca: cert.toString(),
  }
}

export function pairingCodes({ serverName, endpoint, tlsCert, signer }) {
  const loopback = new URL(endpoint).hostname === '127.0.0.1'
  const self = {
    serverName,
    endpoint,
    key: publicKey(signer),
    certificate: new X509Certificate(tlsCert).raw.toString('base64url'),
  }
  function local(userId, name) {
    const actor = { ...self, userId, name: name ?? serverName }
    pin(actor, loopback)
    return actor
  }
  function encode(body) {
    return Buffer.from(canonical({ body, signature: signature(body, signer) })).toString(
      'base64url',
    )
  }
  function read(code, expected) {
    try {
      check(isPairingCode(code))
      const packet = JSON.parse(Buffer.from(code, 'base64url').toString('utf8'))
      const { body, signature: sig } = packet
      check(Buffer.from(canonical(packet)).toString('base64url') === code)
      check(
        body.version === protocol &&
          body.kind === expected &&
          Number.isSafeInteger(body.expires) &&
          body.expires > Date.now() &&
          body.expires <= Date.now() + lifetime + 30_000 &&
          typeof body.nonce === 'string' &&
          /^[\w-]{32}$/.test(body.nonce),
      )
      check(verified(body, body.actor.key, sig))
      pin(body.actor, loopback)
      check(
        body.actor.serverName !== serverName &&
          body.actor.key !== self.key &&
          body.actor.endpoint !== endpoint,
      )
      return body
    } catch {
      throw new UserError('Invalid, expired or incompatible pairing code')
    }
  }
  const nonce = () => randomBytes(24).toString('base64url')
  function offer(actor, roomId, roomName, introductions = false) {
    checkRoomName(roomName)
    const body = {
      version: protocol,
      kind: 'offer',
      actor,
      roomId,
      ...(introductions && { introductions: true }),
      ...(roomName !== undefined && { roomName }),
      nonce: nonce(),
      expires: Date.now() + lifetime,
    }
    return { body, code: encode(body) }
  }
  function answer(actor, code) {
    const offer = read(code, 'offer')
    checkRoomName(offer.roomName)
    check(offer.introductions === undefined || (offer.introductions === true && !!offer.roomName))
    check(
      typeof offer.roomId === 'string' &&
        /^![\w-]{24}:/.test(offer.roomId) &&
        offer.roomId.slice(26) === offer.actor.serverName,
    )
    const body = {
      version: protocol,
      kind: 'answer',
      actor,
      nonce: nonce(),
      expires: offer.expires,
      offer: digest(offer),
      ...(offer.introductions && { introductions: true }),
    }
    return { offer, body, code: encode(body) }
  }
  function accept(offer, code) {
    const answer = read(code, 'answer')
    check(answer.introductions === offer.introductions)
    check(answer.offer === digest(offer) && answer.expires === offer.expires)
    return answer
  }
  return {
    endpoint,
    serverName,
    local,
    offer,
    answer,
    accept,
    fingerprint: (offer, answer) => display([offer, answer]),
    peerFingerprint: (actor) => display([actor.serverName, actor.key]),
    match: (actor) => Object.keys(self).every((key) => actor[key] === self[key]),
    pin: (actor) => pin(actor, loopback),
  }
}
