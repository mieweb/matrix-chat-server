import { createPublicKey, type KeyObject, sign, verify } from 'node:crypto'
import { MatrixError } from '../errors.js'
import { assertServerName } from '../server-name.js'

export type Signer = { keyId: string; privateKey: KeyObject }
export type SignedRequest = {
  method: string
  uri: string
  origin: string
  destination: string
  content?: unknown
}

const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const invalid = () => new Error('Invalid Matrix signing input')

// Matrix canonical JSON sorts by Unicode code point. UTF-8 preserves this
// ordering, while JavaScript's default string sort compares UTF-16 code units.
export function canonical(value: unknown): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'string' && !/[\uD800-\uDFFF]/u.test(value)) return JSON.stringify(value)
  if (typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0))
    return String(value)
  if (Array.isArray(value)) return '[' + Array.from(value, canonical).join(',') + ']'
  if (record(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    return '{' + keys.map((key) => canonical(key) + ':' + canonical(value[key])).join(',') + '}'
  }
  throw invalid()
}

const base64 = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '')
function decoded(value: unknown, bytes: number) {
  // Node's decoder also accepts URL-safe, whitespace and padded forms.
  if (typeof value !== 'string' || value.length !== Math.ceil((bytes * 4) / 3)) return
  const data = Buffer.from(value, 'base64')
  if (data.length === bytes && base64(data) === value) return data
}

export const validKeyId = (id: string) =>
  typeof id === 'string' && /^ed25519:[a-zA-Z0-9_]+$/.test(id)
export const validPublicKey = (key: string) => decoded(key, 32) !== undefined

function validateSigner({ keyId, privateKey }: Signer) {
  if (
    !validKeyId(keyId) ||
    privateKey?.type !== 'private' ||
    privateKey.asymmetricKeyType !== 'ed25519'
  )
    throw invalid()
}

export function publicKey(signer: Signer) {
  validateSigner(signer)
  const { x } = createPublicKey(signer.privateKey).export({ format: 'jwk' })
  if (!x) throw invalid()
  return base64(Buffer.from(x, 'base64url'))
}

export function signature(value: unknown, signer: Signer) {
  validateSigner(signer)
  return base64(sign(null, Buffer.from(canonical(value)), signer.privateKey))
}

export function verified(value: unknown, key: string, sig: unknown) {
  const bytes = decoded(key, 32)
  const signature = decoded(sig, 64)
  if (!bytes || !signature) return false
  const publicKey = createPublicKey({
    format: 'jwk',
    key: { kty: 'OKP', crv: 'Ed25519', x: bytes.toString('base64url') },
  })
  return verify(null, Buffer.from(canonical(value)), publicKey, signature)
}

export function serverKeys(serverName: string, signer: Signer, validUntil: number) {
  assertServerName(serverName)
  const data = {
    server_name: serverName,
    valid_until_ts: validUntil,
    verify_keys: { [signer.keyId]: { key: publicKey(signer) } },
    old_verify_keys: {},
  }
  return { ...data, signatures: { [serverName]: { [signer.keyId]: signature(data, signer) } } }
}

// A self-signature alone is not proof of peer identity. The administrator
// supplies the expected key independently of this document.
export function verifyServerKeys(
  document: unknown,
  serverName: string,
  keyId: string,
  expectedPublicKey: string,
  now: number,
): boolean {
  try {
    assertServerName(serverName)
    if (
      !record(document) ||
      !validKeyId(keyId) ||
      document.server_name !== serverName ||
      typeof document.valid_until_ts !== 'number' ||
      !(document.valid_until_ts > now)
    )
      return false
    const { signatures, unsigned, ...signed } = document
    const keys = record(document.verify_keys) && document.verify_keys[keyId]
    const signer = record(signatures) && signatures[serverName]
    return (
      record(keys) &&
      keys.key === expectedPublicKey &&
      record(signer) &&
      verified(signed, expectedPublicKey, signer[keyId])
    )
  } catch {
    return false
  }
}

function signedRequest({ method, uri, origin, destination, content }: SignedRequest) {
  assertServerName(origin)
  assertServerName(destination)
  if (!/^[A-Z]+$/.test(method) || !/^\/[^\s#\\]*$/.test(uri)) throw invalid()
  return { method, uri, origin, destination, ...(content === undefined ? {} : { content }) }
}

export function authorization(request: SignedRequest, signer: Signer) {
  const signed = signedRequest(request)
  const sig = signature(signed, signer)
  return `X-Matrix origin="${signed.origin}",destination="${signed.destination}",key="${signer.keyId}",sig="${sig}"`
}

// RFC 9110 auth-params. Accept colons in unquoted tokens for older peers.
// Parse at the current position so malformed or duplicate fields cannot hide.
function parameters(header: string | null) {
  const scheme = header?.match(/^X-Matrix +/i)
  if (!header || !scheme || /[^\t\x20-\x7e\x80-\xff]/.test(header)) throw invalid()
  const result = new Map<string, string>()
  const param =
    /([!#$%&'*+.^_`|~0-9A-Za-z-]+)[ \t]*=[ \t]*(?:"((?:[^"\\]|\\.)*)"|([!#$%&'*+.^_`|~0-9A-Za-z:-]+))[ \t]*/y
  param.lastIndex = scheme[0].length
  while (true) {
    const match = param.exec(header)
    if (!match) throw invalid()
    const name = match[1].toLowerCase()
    if (result.has(name)) throw invalid()
    result.set(name, match[2]?.replace(/\\(.)/g, '$1') ?? match[3])
    if (param.lastIndex === header.length) return result
    if (header[param.lastIndex++] !== ',') throw invalid()
    while (header[param.lastIndex] === ' ' || header[param.lastIndex] === '\t') param.lastIndex++
  }
}

export function authenticate(
  header: string | null,
  request: Omit<SignedRequest, 'origin'>,
  lookup: (origin: string, keyId: string) => string | undefined,
): string {
  try {
    const params = parameters(header)
    const origin = params.get('origin')
    const keyId = params.get('key')
    if (
      !origin ||
      !keyId ||
      !validKeyId(keyId) ||
      (params.has('destination') && params.get('destination') !== request.destination)
    )
      throw invalid()
    const signed = signedRequest({ ...request, origin })
    const key = lookup(origin, keyId)
    if (key && verified(signed, key, params.get('sig'))) return origin
  } catch {
    // Do not reflect credential material or distinguish unknown callers.
  }
  throw new MatrixError(401, 'M_UNAUTHORIZED', 'Invalid federation credentials')
}
