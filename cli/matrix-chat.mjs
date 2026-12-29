#!/usr/bin/env node
import { createPairing } from './pair.mjs'
import { networkOptions, credentials } from './network.mjs'
import { runCommand, terminal } from './terminal.mjs'
import { parseArgs } from 'node:util'
import { spawn } from 'node:child_process'
import { openProfile, label, UserError } from './profile.mjs'
import { openRoom } from './room.mjs'
import { listen, routes } from './http.mjs'

const help = `matrix-chat (--anon | --oidc ISSUER --client-id ID) [--room general] [--port 8787] [--data-dir PATH | --temporary] [--no-open]

Starts a private SQLite room at 127.0.0.1. Press Ctrl+C to stop.
Use --port 0 for an available port. Temporary profiles are erased on exit.
Add --lan [--address IP] [--lan-port 8788] [--tls-cert FILE --tls-key FILE] to invite guests.
In another terminal use matrix-chat join [--name NAME], rooms, who, talk "text", share or revoke ID.
Use --peer-only instead of --lan for a private browser and a TLS peer listener.
Pairing commands: pair, connect, accept, approve, decline, status, retry, pause, resume, remove, disconnect.
Provide the same --data-dir PATH for a custom or temporary profile.`

function parse() {
  const bool = { type: 'boolean' }
  const string = { type: 'string' }
  let args
  try {
    args = parseArgs({
      options: {
        anon: bool,
        lan: bool,
        'peer-only': bool,
        address: string,
        'lan-port': string,
        'tls-cert': string,
        'tls-key': string,
        oidc: string,
        'client-id': string,
        room: string,
        'data-dir': string,
        temporary: bool,
        'no-open': bool,
        port: string,
        help: { type: 'boolean', short: 'h' },
      },
    }).values
  } catch {
    throw new UserError('Invalid arguments. Run matrix-chat --help.')
  }
  if (args.help) return
  if (args.anon && (args.oidc !== undefined || args['client-id'] !== undefined))
    throw new UserError('Choose only one sign-in mode.')
  if (!args.anon) {
    if (!args.oidc || !args['client-id'])
      throw new UserError('Specify --anon or --oidc ISSUER --client-id ID.')
    if (!args['client-id'].trim() || !args.oidc.startsWith('https://'))
      throw new UserError('OIDC requires an HTTPS issuer and a client ID.')
  }
  if (args.temporary && args['data-dir'] !== undefined)
    throw new UserError('Use --temporary without --data-dir.')
  const port = args.port ?? '8787'
  if (!/^\d{1,5}$/.test(port) || +port > 65535) throw new UserError('Invalid port.')
  return {
    network: networkOptions(args),
    mode: args.anon ? 'anon' : 'oidc',
    issuer: args.oidc,
    clientId: args['client-id'],
    room: label(args.room ?? 'general', 'room name'),
    port: +port,
    dataDir: args['data-dir'],
    temporary: !!args.temporary,
    open: !args['no-open'],
  }
}

function openBrowser(url) {
  const command =
    process.platform === 'darwin'
      ? 'open'
      : process.platform === 'win32'
        ? 'explorer.exe'
        : 'xdg-open'
  const child = spawn(command, [url], { stdio: 'ignore', detached: true })
  child.on('error', () => console.error('Open the room URL in your browser.'))
  child.unref()
}

async function main() {
  process.umask(0o077)
  const [action, ...args] = process.argv.slice(2)
  if (action && !action.startsWith('-')) return runCommand(action, args)
  const options = parse()
  if (!options) return console.log(help)
  // Resolve and validate the configured issuer before creating a profile
  // or opening any listener. A failed discovery never changes login policy.
  let bindOrigins
  if (options.mode === 'oidc') {
    const { discoverOidc } = await import('./oidc.mjs')
    try {
      bindOrigins = await discoverOidc(options)
    } catch {
      throw new UserError(
        'Unable to verify the OIDC issuer. Check HTTPS discovery and the client ID.',
      )
    }
  }
  const profile = openProfile(options)
  let local, remote
  try {
    const host = await openRoom(profile, options)
    host.terminal = terminal(profile, host, options)
    if (options.network) {
      const n = options.network
      const { tls, fingerprint, certFile } = credentials(profile.path, n)
      remote = await listen(n.port, routes(profile, host, options, true), n.address, tls)
      if (!n.peerOnly) options.guestOrigin = remote.origin
      options.pairing = await createPairing({
        ...profile,
        endpoint: remote.origin,
        tlsCert: tls.cert,
        makeServer: host.makeServer,
        onRoom: host.onRoom,
      })
      console.log((n.peerOnly ? 'Peer URL  ' : 'LAN URL   ') + remote.origin + '/')
      console.log('TLS       ' + n.name + ' · SHA-256 ' + fingerprint)
      console.log(
        n.peerOnly
          ? 'Matrix federation only. Open the local room URL below.'
          : 'Verify    ' + certFile + ' before sharing',
      )
    }
    local = await listen(options.port, routes(profile, host, options))
    if (bindOrigins)
      options.oidc = bindOrigins([
        local.origin,
        ...(options.guestOrigin ? [options.guestOrigin] : []),
      ])
    const url = local.origin + '/'
    profile.started(url)
    console.log('Room URL  ' + url)
    console.log(
      'Room      ' +
        host.room.name +
        (options.guestOrigin ? ' (invited guests)' : ' (this device only)'),
    )
    console.log('Data      ' + profile.path)
    if (options.temporary)
      console.log('Temporary room. Messages, accounts and keys are erased on exit.')
    if (options.open) openBrowser(url)
    await new Promise((resolve) => {
      process.once('SIGINT', resolve)
      process.once('SIGTERM', resolve)
    })
  } finally {
    await remote?.close()
    await local?.close()
    await options.pairing?.close()
    profile.close()
  }
}
main().catch((error) => {
  console.error(
    error instanceof UserError
      ? error.message
      : error.code === 'EADDRINUSE'
        ? 'Port already in use. Try --port 0.'
        : 'Unable to start matrix-chat. Check your profile, permissions and configuration.',
  )
  process.exitCode = 1
})
