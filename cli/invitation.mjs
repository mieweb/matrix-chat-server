import { X509Certificate } from 'node:crypto'
import { request } from 'node:https'
import { checkServerIdentity, DEFAULT_MIN_VERSION } from 'node:tls'
import { federationEndpoint } from '../dist/federation/network-policy.js'
import { payload } from '../dist/request.js'
import { privateAddress } from './network.mjs'
import { isPairingCode } from './peer-code.mjs'
import { UserError } from './profile.mjs'

export const answerPath = '/_mxchat/v1/answer'

// The invitation pins one private IP and one self-signed leaf. This exchange
// sends the signed answer only. It does not establish trust or room membership.
export async function sendAnswer(peer, code) {
  const unavailable = new UserError(
    'Unable to deliver the answer. Check the invitation and connection.',
  )
  try {
    const { endpoint, lookup } = federationEndpoint(peer.baseUrl, peer.address)
    if (
      !isPairingCode(code) ||
      endpoint.hostname !== peer.address ||
      !(peer.address === '127.0.0.1' || privateAddress(peer.address))
    )
      throw unavailable
    const leaf = new X509Certificate(peer.ca)
    const body = JSON.stringify({ code })
    await new Promise((resolve, reject) => {
      const req = request(
        endpoint,
        {
          path: answerPath,
          method: 'POST',
          lookup,
          ca: peer.ca,
          checkServerIdentity(host, cert) {
            return (
              checkServerIdentity(host, cert) ||
              (leaf.raw.equals(cert.raw) ? undefined : unavailable)
            )
          },
          minVersion: DEFAULT_MIN_VERSION === 'TLSv1.3' ? 'TLSv1.3' : 'TLSv1.2',
          rejectUnauthorized: true,
          agent: false,
          signal: AbortSignal.timeout(9000),
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        },
        (res) => {
          res.destroy()
          if (res.statusCode === 204) resolve()
          else reject(unavailable)
        },
      )
      req.on('error', reject)
      req.end(body)
    })
  } catch {
    throw unavailable
  }
}

// Use the same denial response for invalid data, no offer, and a failed
// signature or replay check. Only the owner can inspect a pending answer.
export async function receiveAnswer(request, accept) {
  const denied = () => new Response(null, { status: 404 })
  try {
    const url = new URL(request.url)
    if (
      request.method !== 'POST' ||
      url.href !== url.origin + answerPath ||
      request.headers.get('content-type') !== 'application/json'
    )
      return denied()
    const data = await payload(request)
    if (Object.keys(data).length !== 1 || !isPairingCode(data.code)) return denied()
    await accept(data.code)
    return new Response(null, { status: 204 })
  } catch {
    return denied()
  }
}
