import { createRequire } from 'node:module'
// Provision once outside the release. Only public pins are shared among the
// three peers. The runtime reads signing and TLS private keys for its own role.
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  X509Certificate,
} from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createSecureContext } from 'node:tls'
import { names } from '../engines.mjs'

function signingPin(privateKey) {
  const { x } = createPublicKey(privateKey).export({ format: 'jwk' })
  if (privateKey.asymmetricKeyType !== 'ed25519') throw Error('Invalid signing identity')
  return Buffer.from(x, 'base64url').toString('base64').replace(/=+$/, '')
}

function checkPort(port) {
  if (!Number.isInteger(port) || port < 1024 || port + names.length - 1 > 65535)
    throw Error('Expected three consecutive unprivileged ports')
}

export function loadNativeConfig(engine, directory = process.env.MATRIX_NATIVE_CONFIG) {
  if (!directory || !names.includes(engine)) throw Error('Missing native lab configuration')
  const read = (name) => readFileSync(join(directory, name), 'utf8')
  const { firstPort, pins } = JSON.parse(read('peers.json'))
  checkPort(firstPort)
  const peers = {}
  for (const [index, name] of names.entries()) {
    const port = firstPort + index
    const ca = read(name + '.crt')
    const certificate = new X509Certificate(ca)
    if (!certificate.checkIP('127.0.0.1') || certificate.validToDate.getTime() <= Date.now())
      throw Error('Invalid or expired lab TLS certificate for ' + name)
    peers[name] = {
      serverName: name + '.native.test:' + port,
      keyId: 'ed25519:lab',
      publicKey: pins[name],
      baseUrl: 'https://127.0.0.1:' + port,
      address: '127.0.0.1',
      ca,
    }
  }
  const own = peers[engine]
  const privateKey = createPrivateKey(read(engine + '.signing.pem'))
  if (
    new Set(names.map((name) => pins[name])).size !== names.length ||
    own.publicKey !== signingPin(privateKey)
  )
    throw Error('Native signing identity mismatch')
  const https = { key: read(engine + '.tls.pem'), cert: own.ca }
  createSecureContext(https)
  return {
    requireExistingIdentity: existsSync(join(directory, 'identity-bound')),
    serverName: own.serverName,
    signer: { keyId: own.keyId, privateKey },
    port: firstPort + names.indexOf(engine),
    peers,
    https,
  }
}

if (import.meta.main) {
  const { execFileSync } = createRequire(import.meta.url)('node:child_process')
  const [, , path, port] = process.argv
  if (!path || process.argv.length > 4)
    throw Error('Supply a configuration path and optional first port')
  const directory = resolve(path)
  if (!existsSync(directory)) {
    const firstPort = Number(port ?? 19441)
    checkPort(firstPort)
    const stage = mkdtempSync(directory + '.new-')
    try {
      const pins = {}
      for (const name of names) {
        const { privateKey } = generateKeyPairSync('ed25519')
        writeFileSync(
          join(stage, name + '.signing.pem'),
          privateKey.export({ format: 'pem', type: 'pkcs8' }),
          { mode: 0o600 },
        )
        pins[name] = signingPin(privateKey)
        execFileSync(
          'openssl',
          [
            'req',
            '-x509',
            '-newkey',
            'rsa:2048',
            '-nodes',
            '-days',
            '365',
            '-subj',
            '/CN=' + name + '.native.test',
            '-addext',
            'subjectAltName=IP:127.0.0.1',
            '-keyout',
            join(stage, name + '.tls.pem'),
            '-out',
            join(stage, name + '.crt'),
          ],
          { stdio: 'ignore' },
        )
      }
      writeFileSync(join(stage, 'peers.json'), JSON.stringify({ firstPort, pins }) + '\n')
      for (const name of names) loadNativeConfig(name, stage)
      renameSync(stage, directory)
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  }
  for (const name of names) {
    const config = loadNativeConfig(name, directory)
    if (port !== undefined && config.port !== Number(port) + names.indexOf(name))
      throw Error('Existing native ports differ. Preserve the established peer identities.')
    console.log('Validated native configuration for ' + config.serverName)
  }
}
