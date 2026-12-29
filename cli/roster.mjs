import { randomBytes } from 'node:crypto'
import { userParts } from '../dist/federation/devices.js'
import {
  authenticate,
  publicKey,
  signature,
  validPublicKey,
  verified,
} from '../dist/federation/signing.js'
import { connection } from '../dist/federation/transport.js'
import { assertServerName } from '../dist/server-name.js'
import { label, UserError } from './profile.mjs'

const prefix = '/_mxchat/v1/roster/'
export const isRoster = (pathname) => pathname.startsWith(prefix)
const protocol = 'org.mieweb.mxchat.roster/1'
const skew = 60_000
const recent = new WeakMap()
const path = (roomId, nonce, timestamp) =>
  prefix + encodeURIComponent(roomId) + '?nonce=' + nonce + '&ts=' + timestamp

function check(ok) {
  if (!ok) throw new UserError('Invalid room introductions.')
}

function checkRoom(roomId, owner) {
  check(typeof roomId === 'string' && /^![\w-]{24}:/.test(roomId) && roomId.slice(26) === owner)
}

// Retain only authenticated challenges during their acceptance window. The
// signature also binds the exact encoded path, including the clock and nonce.
function consume(signer, origin, nonce, timestamp) {
  const now = Date.now()
  check(Math.abs(timestamp - now) <= skew)
  const origins = recent.get(signer.privateKey) ?? new Map()
  const seen = origins.get(origin) ?? new Map()
  for (const [id, until] of seen) if (until < now) seen.delete(id)
  check(!seen.has(nonce) && seen.size < 4096)
  seen.set(nonce, timestamp + skew)
  origins.set(origin, seen)
  recent.set(signer.privateKey, origins)
}

// One server can vouch for several people. A signing key or listener cannot
// stand for two servers. Former members have verification keys but no route.
function checkActors(actors, owner, recipient, codes) {
  check(Array.isArray(actors))
  const users = new Set()
  const servers = new Map()
  const keys = new Map()
  const endpoints = new Map()
  for (const actor of [owner, recipient]) {
    keys.set(actor.key, actor.serverName)
    endpoints.set(actor.endpoint, actor.serverName)
  }
  for (const actor of actors) {
    const { serverName, userId, key, name, endpoint, certificate, retired } = actor
    const fields =
      retired === true
        ? ['serverName', 'userId', 'key', 'name', 'retired']
        : ['serverName', 'userId', 'key', 'name', 'endpoint', 'certificate']
    check(
      Object.keys(actor).length === fields.length &&
        fields.every((field) => Object.hasOwn(actor, field)),
    )
    assertServerName(serverName)
    check(serverName !== owner.serverName && serverName !== recipient.serverName)
    check(userParts(userId).server === serverName && !users.has(userId))
    check(name === label(name, 'display name') && !/[\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(name))
    check(validPublicKey(key) && (!keys.has(key) || keys.get(key) === serverName))
    const prior = servers.get(serverName)
    check(!prior || prior.key === key)
    if (!retired) {
      check(typeof endpoint === 'string' && typeof certificate === 'string')
      check(!endpoints.has(endpoint) || endpoints.get(endpoint) === serverName)
      check(
        !prior ||
          prior.retired ||
          (prior.endpoint === endpoint && prior.certificate === certificate),
      )
      // Verify addresses and certificate validity against the receiving
      // installation's network policy before handing introductions to it.
      codes?.pin(actor)
      endpoints.set(endpoint, serverName)
    }
    if (!prior || !retired) servers.set(serverName, actor)
    users.add(userId)
    keys.set(key, serverName)
  }
}

export async function readRoster({ serverName, signer, owner, roomId, codes, known = [] }) {
  try {
    checkRoom(roomId, owner.serverName)
    const nonce = randomBytes(24).toString('base64url')
    const peer = connection(serverName, signer, codes.pin(owner))
    const { body, signature: sig } = await peer.signed(path(roomId, nonce, Date.now()))
    check(
      body?.version === protocol &&
        body.roomId === roomId &&
        body.recipient === serverName &&
        body.nonce === nonce &&
        verified(body, owner.key, sig),
    )
    checkActors(
      body.actors,
      owner,
      { serverName, key: publicKey(signer), endpoint: codes.endpoint },
      codes,
    )
    for (const contact of known) {
      const actor = body.actors.find((a) => a.userId === contact.userId)
      check(
        actor &&
          actor.key === contact.key &&
          (actor.retired ||
            contact.retired ||
            (actor.endpoint === contact.endpoint && actor.certificate === contact.certificate)),
      )
    }
    return body.actors
  } catch {
    throw new UserError('Unable to verify room introductions.')
  }
}

export async function serveRoster(request, { serverName, signer, lookup, roster }) {
  try {
    const url = new URL(request.url)
    check(request.method === 'GET' && isRoster(url.pathname))
    const roomId = decodeURIComponent(url.pathname.slice(prefix.length))
    checkRoom(roomId, serverName)
    const nonce = url.searchParams.get('nonce')
    const timestamp = Number(url.searchParams.get('ts'))
    check(/^[\w-]{32}$/.test(nonce) && Number.isSafeInteger(timestamp))
    const uri = path(roomId, nonce, timestamp)
    const header = request.headers.get('authorization')
    check(request.url === url.origin + uri && header && Buffer.byteLength(header) <= 4096)
    let requester
    const recipient = authenticate(
      header,
      { method: 'GET', uri, destination: serverName },
      (origin, id) => {
        requester = lookup(origin)
        if (id === 'ed25519:chat' && requester?.serverName === origin && !requester.retired)
          return requester.key
      },
    )
    check(recipient !== serverName)
    const actors = await roster(roomId, recipient)
    checkActors(actors, { serverName, key: publicKey(signer), endpoint: url.origin }, requester)
    // Only an authorized member can spend its own replay budget.
    consume(signer, recipient, nonce, timestamp)
    const body = { version: protocol, roomId, recipient, nonce, actors }
    const response = JSON.stringify({ body, signature: signature(body, signer) })
    check(Buffer.byteLength(response) <= 65536)
    return new Response(response, {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
  } catch {
    return new Response(null, { status: 404 })
  }
}
