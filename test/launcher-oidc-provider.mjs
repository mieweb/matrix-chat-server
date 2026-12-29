import { strict as assert } from 'node:assert'
import { createHash, generateKeyPairSync, sign, X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'

export const clientId = 'matrix-chat'
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })

// Production discovery, code exchange, JWT signature validation and identity
// mapping all run against these synthetic responses.
export function identityProvider(issuer) {
  const metadata = {
    issuer,
    authorization_endpoint: issuer + '/authorize',
    token_endpoint: issuer + '/token',
    jwks_uri: issuer + '/keys',
    id_token_signing_alg_values_supported: ['RS256'],
    code_challenge_methods_supported: ['S256'],
  }
  const mock = { metadata, claims: {}, requests: 0 }
  mock.respond = async (url, init) => {
    if (mock.down) throw new Error('private provider error')
    if (url === issuer + '/.well-known/openid-configuration') return Response.json(metadata)
    if (url === metadata.jwks_uri)
      return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: '1' }] })
    assert.equal(url, issuer + '/token')
    assert.equal(init.method, 'POST')
    const body = new URLSearchParams(init.body)
    assert.equal(body.get('grant_type'), 'authorization_code')
    assert.equal(body.get('client_id'), clientId)
    assert.equal(body.get('code'), 'single-code')
    assert.equal(body.get('redirect_uri'), mock.params.get('redirect_uri'))
    assert.equal(
      createHash('sha256').update(body.get('code_verifier')).digest('base64url'),
      mock.params.get('code_challenge'),
    )
    mock.requests++
    const now = Math.floor(Date.now() / 1000)
    const claims = {
      iss: issuer,
      aud: clientId,
      sub: 'person-a',
      name: 'Sasha',
      nonce: mock.params.get('nonce'),
      iat: now,
      exp: now + 300,
      ...mock.claims,
    }
    const json = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const data = json({ alg: 'RS256', kid: '1' }) + '.' + json(claims)
    const signature = sign('sha256', Buffer.from(data), privateKey)
    if (mock.badSignature) signature[0] ^= 1
    return Response.json({
      token_type: 'Bearer',
      access_token: 'private-provider-token',
      id_token: data + '.' + signature.toString('base64url'),
    })
  }
  mock.authorize = (url) => {
    const request = new URL(url)
    assert.equal(request.origin + request.pathname, metadata.authorization_endpoint)
    mock.params = request.searchParams
    const callback = new URL(mock.params.get('redirect_uri'))
    callback.searchParams.set('state', mock.params.get('state'))
    callback.searchParams.set('code', 'single-code')
    return callback
  }
  return mock
}

// Real HTTPS discovery, token and JWK requests from the child process. Trust
// the synthetic issuer certificate only in that process, with TLS still on.
export async function serveIssuer(t, path) {
  const key = execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-keyout',
      '-',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  )
  const cert = new X509Certificate(key).toString()
  const ca = join(path, 'issuer.pem')
  writeFileSync(ca, cert)
  const server = createServer({ key, cert }, async (req, res) => {
    const response = await mock.respond(origin + req.url, {
      method: req.method,
      body: await text(req),
    })
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(await response.text())
  })
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'https://127.0.0.1:' + server.address().port
  const issuer = origin + '/tenant'
  const mock = identityProvider(issuer)
  return { ca, issuer, mock }
}
