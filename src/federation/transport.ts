import { request } from 'node:https'
import { DEFAULT_MIN_VERSION } from 'node:tls'
import { federationEndpoint } from './network-policy.js'
import { MatrixError } from '../errors.js'
import { assertServerName } from '../server-name.js'
import {
  authorization,
  validKeyId,
  validPublicKey,
  verifyServerKeys,
  type Signer,
} from './signing.js'

export interface Peer {
  serverName: string
  keyId: string
  /** Raw Ed25519 public key, unpadded standard base64, provisioned out of band. */
  publicKey: string
  /** Explicit HTTPS origin. No redirects, delegation or automatic discovery. */
  baseUrl?: string
  /** Pin one exact socket address. Required for private and loopback deployments. */
  address?: string
  ca?: string
  /** Keep historical signatures verifiable. Never authenticate or contact this server. */
  verifyOnly?: boolean
}

// Preserve an explicit backfill denial internally without exposing peer errors.
export class BackfillDenied extends MatrixError {}
const unavailable = (ErrorType = MatrixError) =>
  new ErrorType(502, 'M_UNKNOWN', 'Federation peer unavailable')
export const serverKeyPath = '/_matrix/key/v2/server'

/** Only configured endpoints can be contacted. No user-derived hosts or paths. */
export function connection(origin: string, signer: Signer, peer: Peer) {
  const { serverName: destination, keyId, publicKey, ca, verifyOnly = false } = peer
  assertServerName(destination)
  if (
    destination === origin ||
    !validKeyId(keyId) ||
    !validPublicKey(publicKey) ||
    typeof verifyOnly !== 'boolean'
  )
    throw new Error('Invalid federation peer')
  const route = verifyOnly
    ? undefined
    : federationEndpoint(peer.baseUrl ?? 'https://' + destination, peer.address)

  async function getResponse(
    uri: string,
    auth?: string,
    content?: object,
    method = content ? 'PUT' : 'GET',
    onDispatch?: (pending: boolean) => void,
  ) {
    if (!route) throw new MatrixError(403, 'M_FORBIDDEN', 'Federation access denied')
    const { endpoint, lookup } = route
    const maxBytes = /^\/_matrix\/federation\/(v1\/backfill|v2\/send_join)\//.test(uri)
      ? 1024 * 1024
      : 65536
    onDispatch?.(true)
    const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const body = content && JSON.stringify(content)
      const req = request(
        endpoint,
        {
          path: uri,
          method,
          ca,
          lookup,
          minVersion: DEFAULT_MIN_VERSION === 'TLSv1.3' ? 'TLSv1.3' : 'TLSv1.2',
          rejectUnauthorized: true,
          agent: false,
          signal: AbortSignal.timeout(9000),
          headers: {
            ...(auth && { authorization: auth }),
            ...(body && {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
            }),
          },
        },
        (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on('error', reject)
          if (res.statusCode !== 200) {
            reject(res.statusCode)
            res.destroy()
            return
          }
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > maxBytes) res.destroy(unavailable())
            else chunks.push(chunk)
          })
          res.on('end', () => {
            try {
              const data = JSON.parse(
                new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)),
              )
              if (!data || typeof data !== 'object' || Array.isArray(data)) throw unavailable()
              resolve(data)
            } catch {
              reject(unavailable())
            }
          })
        },
      )
      req.on('error', reject)
      req.end(body)
    }).catch((reason) => {
      // A missing route is a definite refusal. An interrupted response or
      // server error can follow a committed write, so leave it pending.
      if (reason === 404) onDispatch?.(false)
      if (reason === 403 && uri.startsWith('/_matrix/federation/v1/backfill/'))
        throw unavailable(BackfillDenied)
      throw unavailable()
    })
    return result
  }

  async function verifyPeer() {
    const doc = await getResponse(serverKeyPath)
    if (!verifyServerKeys(doc, destination, keyId, publicKey, Date.now())) throw unavailable()
  }

  async function signed(
    uri: string,
    content?: object,
    method: 'GET' | 'PUT' | 'POST' = content ? 'PUT' : 'GET',
    onDispatch?: (pending: boolean) => void,
  ) {
    await verifyPeer()
    const header = authorization({ origin, destination, method, uri, content }, signer)
    return getResponse(uri, header, content, method, onDispatch)
  }
  return { keyId, publicKey, verifyOnly, verifyPeer, signed }
}
