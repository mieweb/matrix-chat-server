import { RECONFIRM } from '../revisions.js'
import { createHash } from 'node:crypto'
import { MatrixError } from '../errors.js'
import type { Content, RoomEvent } from '../model.js'
import { assertServerName } from '../server-name.js'
import { userParts } from './devices.js'
import type { Peer } from './transport.js'
import { canonical, signature, validKeyId, verified, type Signer } from './signing.js'

type Pin = Pick<Peer, 'keyId' | 'publicKey'>
export type PduInput = Omit<RoomEvent, 'event_id' | 'unsigned'> & {
  depth: number
  prev_events: string[]
  auth_events: string[]
  origin?: string
}
export type Pdu = PduInput & {
  hashes: { sha256: string }
  signatures: Record<string, Record<string, string>>
}

const invalid = () => new MatrixError(400, 'M_BAD_JSON', 'Invalid room version 11 event')
const denied = () => new MatrixError(403, 'M_FORBIDDEN', 'Room event verification failed')
const object = (value: unknown): value is Content =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const short = (value: unknown): value is string =>
  typeof value === 'string' && Buffer.byteLength(value) <= 255
function links(value: unknown, max: number) {
  return (
    Array.isArray(value) &&
    value.length <= max &&
    new Set(value).size === value.length &&
    value.every((id) => typeof id === 'string' && /^\$[A-Za-z0-9_-]{43}$/.test(id))
  )
}

// This layer authenticates an event. The room still needs to check the
// referenced state, membership, allowed event types, depth and predecessors.
function check(input: Content, serverName: string): asserts input is Content & PduInput {
  assertServerName(serverName)
  if (
    !short(input.room_id) ||
    !/^![!-9;-~]+:/.test(input.room_id) ||
    !short(input.type) ||
    !input.type ||
    !object(input.content) ||
    ('state_key' in input && !short(input.state_key)) ||
    !Number.isSafeInteger(input.depth) ||
    Number(input.depth) < 0 ||
    !Number.isSafeInteger(input.origin_server_ts) ||
    Number(input.origin_server_ts) < 0 ||
    Number(input.origin_server_ts) > 8.64e15 ||
    !links(input.prev_events, 20) ||
    !links(input.auth_events, 10) ||
    ('origin' in input && input.origin !== serverName) ||
    'event_id' in input ||
    'hashes' in input ||
    'signatures' in input ||
    'unsigned' in input ||
    (input.type === 'm.room.create' && input.content.room_version !== '11')
  )
    throw invalid()
  assertServerName(input.room_id.slice(input.room_id.indexOf(':') + 1))
  if (userParts(input.sender).server !== serverName) throw denied()
}

function keep(content: Content, keys: string[]) {
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(content, key)).map((key) => [key, content[key]]),
  )
}

// https://spec.matrix.org/v1.20/rooms/v11/#redactions
function redact(type: string, content: Content): Content {
  switch (type) {
    case 'm.room.create':
      return content
    case 'm.room.member': {
      const kept = keep(content, ['membership', 'join_authorised_via_users_server'])
      const invite = content.third_party_invite
      if (object(invite) && Object.hasOwn(invite, 'signed'))
        kept.third_party_invite = { signed: invite.signed }
      return kept
    }
    case 'm.room.power_levels':
      return keep(content, [
        'ban',
        'events',
        'events_default',
        'invite',
        'kick',
        'redact',
        'state_default',
        'users',
        'users_default',
      ])
    case 'm.room.join_rules':
      return keep(content, ['join_rule', 'allow'])
    case 'm.room.history_visibility':
      return keep(content, ['history_visibility'])
    case 'm.room.redaction':
      return keep(content, ['redacts'])
    default:
      return {}
  }
}

// The same canonical object is used to derive the event ID and sign the event.
// Neither the signatures nor optional fields such as origin are part of it.
function reference(event: Pdu) {
  const {
    room_id,
    sender,
    type,
    content,
    state_key,
    origin_server_ts,
    prev_events,
    auth_events,
    depth,
    hashes,
  } = event
  return {
    room_id,
    sender,
    type,
    content: redact(type, content),
    ...(state_key === undefined ? {} : { state_key }),
    origin_server_ts,
    prev_events,
    auth_events,
    depth,
    hashes,
  }
}

// Drop unsigned annotations and extension fields as well as erased text.
export function redactedPdu(event: Pdu): Pdu {
  return { ...reference(event), signatures: event.signatures }
}

const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest()
const contentHash = (value: PduInput) => digest(value).toString('base64').replace(/=+$/, '')

export function eventId(pdu: Pdu): string {
  return '$' + digest(reference(pdu)).toString('base64url')
}

export function clientEvent(pdu: Pdu): RoomEvent {
  const { room_id, sender, type, content, state_key, origin_server_ts } = pdu
  return {
    event_id: eventId(pdu),
    room_id,
    sender,
    type,
    content: structuredClone(content),
    ...(state_key === undefined ? {} : { state_key }),
    origin_server_ts,
  }
}

/** For an already verified incoming invite. A second signature preserves the ID. */
export function countersignPdu(pdu: Pdu, serverName: string, signer: Signer): Pdu {
  assertServerName(serverName)
  const signed = {
    ...pdu,
    signatures: {
      ...pdu.signatures,
      [serverName]: { [signer.keyId]: signature(reference(pdu), signer) },
    },
  }
  if (Buffer.byteLength(canonical(signed)) > 65536) throw invalid()
  return signed
}

export function signPdu(input: PduInput, serverName: string, signer: Signer): Pdu {
  try {
    check(input, serverName)
    return countersignPdu(
      { ...input, hashes: { sha256: contentHash(input) }, signatures: {} },
      serverName,
      signer,
    )
  } catch (error) {
    if (error instanceof MatrixError) throw error
    throw invalid()
  }
}

/** Verify a complete event, or an empty signed reference during history repair. */
export function verifyPdu(
  value: unknown,
  serverName: string,
  key: Pin,
  cosigner?: Pin & { serverName: string },
  allowScrubbedHistory = false,
): Pdu {
  try {
    if (!object(value) || Buffer.byteLength(canonical(value)) > 65536) throw invalid()
    const { signatures, hashes, unsigned, ...input } = value
    check(input, serverName)
    if (!object(hashes) || typeof hashes.sha256 !== 'string' || !object(signatures)) throw invalid()
    if (Object.keys(hashes).length !== 1) throw invalid()
    const pdu: Pdu = { ...input, hashes: { sha256: hashes.sha256 }, signatures: {} }
    const signed = reference(pdu)
    // Keep only the signatures verified against administrator-provided pins.
    // A second host may already have countersigned an earlier invitation.
    for (const pin of [{ ...key, serverName }, ...(cosigner ? [cosigner] : [])]) {
      assertServerName(pin.serverName)
      const keys = signatures[pin.serverName]
      const sig = object(keys) ? keys[pin.keyId] : undefined
      if (
        !validKeyId(pin.keyId) ||
        typeof sig !== 'string' ||
        !verified(signed, pin.publicKey, sig)
      )
        throw denied()
      pdu.signatures[pin.serverName] = { [pin.keyId]: sig }
    }
    // A scrubbed predecessor still carries its signed reference hash. The
    // history importer requires an authorized redaction in the same commit.
    if (
      allowScrubbedHistory &&
      input.state_key === undefined &&
      Object.keys(input.content).length === 0 &&
      (input.type === 'm.room.message' || input.type === RECONFIRM)
    )
      return redactedPdu(pdu)
    if (hashes.sha256 !== contentHash(input)) throw denied()
    return pdu
  } catch (error) {
    if (error instanceof MatrixError) throw error
    throw invalid()
  }
}
