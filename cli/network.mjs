import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { UserError } from './profile.mjs'

export const privateAddress = (ip) =>
  isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)
export function networkOptions(args) {
  const enabled = args.lan || args['peer-only']
  if (!enabled) {
    if (['address', 'lan-port', 'tls-cert', 'tls-key'].some((key) => args[key] !== undefined))
      throw new UserError('Enable --lan or --peer-only to configure a network listener.')
    return
  }
  if (args.lan && args['peer-only']) throw new UserError('Choose --lan or --peer-only.')
  const choices = Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    list
      .filter((entry) => privateAddress(entry.address) || entry.address === '127.0.0.1')
      .map(({ address }) => ({ name, address })),
  )
  const candidates = choices.filter((item) =>
    args.address ? item.address === args.address : privateAddress(item.address),
  )
  if (candidates.length !== 1)
    throw new UserError('Select one local private IPv4 interface with --address IP.')
  const port = args['lan-port'] ?? '8788'
  if (!/^\d{1,5}$/.test(port) || +port > 65535) throw new UserError('Invalid --lan-port.')
  if (!!args['tls-cert'] !== !!args['tls-key'])
    throw new UserError('Supply both --tls-cert and --tls-key.')
  return {
    ...candidates[0],
    port: +port,
    cert: args['tls-cert'],
    key: args['tls-key'],
    peerOnly: !!args['peer-only'],
  }
}

export function credentials(path, network) {
  const { address } = network
  const certFile = network.cert || join(path, 'lan-' + address + '.pem')
  const keyFile = network.key || join(path, 'lan-' + address + '.key')
  if (!network.cert && !existsSync(certFile) && !existsSync(keyFile)) {
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-days',
          '90',
          '-subj',
          '/CN=' + address,
          '-addext',
          'subjectAltName=IP:' + address,
          '-addext',
          'basicConstraints=critical,CA:FALSE',
          '-addext',
          'extendedKeyUsage=serverAuth',
          '-keyout',
          keyFile,
          '-out',
          certFile,
        ],
        { stdio: 'ignore' },
      )
    } catch {
      throw new UserError(
        'Provide --tls-cert and --tls-key or install OpenSSL with -addext support.',
      )
    }
  }
  const cert = readFileSync(certFile, 'utf8')
  const leaf = new X509Certificate(cert)
  if (
    !leaf.checkIP(address) ||
    Date.parse(leaf.validTo) <= Date.now() ||
    Date.parse(leaf.validFrom) > Date.now()
  )
    throw new UserError('Use a current TLS certificate for the selected IP address.')
  return {
    tls: { cert, key: readFileSync(keyFile), minVersion: 'TLSv1.2' },
    fingerprint: leaf.fingerprint256,
    certFile,
  }
}
