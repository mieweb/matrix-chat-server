#!/usr/bin/env node
import { showHelp } from './help.mjs'
import { createPairing } from './pair.mjs'
import { networkOptions, credentials } from './network.mjs'
import { joinRoom } from './join.mjs'
import { runCommand, runningServer, ownerCommand, terminal } from './terminal.mjs'
import { parseArgs } from 'node:util'
import { resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { openProfile, label, sharedRoomTarget, UserError } from './profile.mjs'
import { openRoom } from './room.mjs'
import { listen, routes } from './http.mjs'

function parse(argv, flow) {
  const bool = { type: 'boolean' }
  const string = { type: 'string' }
  let args
  try {
    args = parseArgs({
      args: argv,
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
        'link-previews': bool,
        port: string,
        help: { type: 'boolean', short: 'h' },
      },
    }).values
  } catch {
    throw new UserError('Invalid arguments. Run mxchat --help.')
  }
  if (args.help) return
  if (args.anon && (args.oidc !== undefined || args['client-id'] !== undefined))
    throw new UserError('Choose only one sign-in mode.')
  if (flow && args.lan)
    throw new UserError(
      'Use --peer-only for invitations. Start --lan separately for browser guests.',
    )
  if (flow === 'join' && args.room !== undefined)
    throw new UserError('The invitation selects the room.')
  const reuse = flow && !args.anon && args.oidc === undefined && args['client-id'] === undefined
  if (!args.anon && !reuse) {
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
    networkArgs: {
      lan: args.lan,
      'peer-only': !!flow || args['peer-only'],
      address: args.address,
      'lan-port': args['lan-port'],
      'tls-cert': args['tls-cert'] && resolve(args['tls-cert']),
      'tls-key': args['tls-key'] && resolve(args['tls-key']),
    },
    requestedPort: args.port,
    reuse,
    sharedName: flow === 'invite' ? sharedRoomTarget(args.room) : undefined,
    mode: args.anon ? 'anon' : 'oidc',
    issuer: args.oidc,
    clientId: args['client-id'],
    room: flow ? 'general' : label(args.room ?? 'general', 'room name'),
    port: +port,
    dataDir: args['data-dir'],
    temporary: !!args.temporary,
    open: !args['no-open'],
    linkPreviews: !!args['link-previews'],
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
  if (
    action === 'help' ||
    (['--help', '-h'].includes(action) && args[0] && !args[0].startsWith('-'))
  ) {
    if (args.length > 1 || (args.length && args[0] !== 'federation'))
      throw new UserError('Usage: mxchat --help [federation]')
    return showHelp(args[0])
  }
  const flow = ['join', 'invite'].includes(action) ? action : undefined
  if (!flow && action && !action.startsWith('-')) return runCommand(action, args)
  const options = parse(flow ? args : process.argv.slice(2), flow)
  if (!options) return showHelp()
  const stop = new AbortController()
  const cancel = () => stop.abort()
  if (flow && !options.temporary) {
    const running = runningServer(options.dataDir)
    if (running) {
      const { mode, issuer, clientId } = options
      let peerUrl
      try {
        const port = +(new URL(running.url).port || 80)
        if (+options.requestedPort && +options.requestedPort !== port) {
          // Verify ownership without enabling a listener on a mismatched server.
          await ownerCommand(running, 'attached')
          throw new UserError('The running server uses a different --port.')
        }
        peerUrl = await ownerCommand(running, 'peer-setup', {
          network: options.networkArgs,
          linkPreviews: options.linkPreviews,
          auth: options.reuse ? undefined : { mode, issuer, clientId },
        })
      } catch (error) {
        // A different profile may have inherited the crashed owner's port.
        // Startup still requires explicit sign-in settings and the SQLite lock.
        if (error.status !== 403 && error.status !== 503) throw error
      }
      if (peerUrl) {
        console.log('Room URL  ' + running.url)
        console.log('Peer URL  ' + peerUrl + '/')
        console.log('Using the running server. Refresh SuperChat if it was already open.')
        process.once('SIGINT', cancel)
        process.once('SIGTERM', cancel)
        return joinRoom(running, flow, options.sharedName, stop.signal)
      }
    }
  }
  if (options.reuse)
    throw new UserError('To start a server, specify --anon or --oidc ISSUER --client-id ID.')
  options.network = networkOptions(options.networkArgs)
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
    async function startNetwork(n) {
      options.network = n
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
    if (options.network) await startNetwork(options.network)
    let enabling
    options.enablePeer = async (args) => {
      if (!options.pairing && !enabling) {
        const n = networkOptions({ ...args, lan: false, 'peer-only': true })
        enabling = startNetwork(n).catch(async (error) => {
          await remote?.close()
          remote = enabling = undefined
          throw error
        })
      }
      await enabling
      // Never silently advertise a different interface or identity when
      // reusing a listener, including one started by a concurrent command.
      const current = options.network
      const requested = networkOptions({
        ...args,
        address: args.address ?? current.address,
        lan: false,
        'peer-only': true,
      })
      if (
        requested.address !== current.address ||
        (args['lan-port'] !== undefined &&
          requested.port !== 0 &&
          requested.port !== +(new URL(remote.origin).port || 443)) ||
        (requested.cert !== undefined &&
          (requested.cert !== current.cert || requested.key !== current.key))
      )
        throw new UserError(
          'Network settings differ from the running server. Check the peer listener.',
        )
      return remote.origin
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
    if (options.linkPreviews) console.log('Link previews contact websites from this server.')
    console.log('Data      ' + profile.path)
    if (options.temporary)
      console.log('Temporary room. Messages, accounts and keys are erased on exit.')
    if (options.open) openBrowser(url)
    process.once('SIGINT', cancel)
    process.once('SIGTERM', cancel)
    if (flow) await joinRoom({ url, owner: profile.owner }, flow, options.sharedName, stop.signal)
    if (!stop.signal.aborted)
      await new Promise((resolve) => stop.signal.addEventListener('abort', resolve, { once: true }))
  } finally {
    await remote?.close()
    await local?.close()
    await options.pairing?.close()
    profile.close()
  }
}
main().catch((error) => {
  if (error.name === 'AbortError') return
  console.error(
    error instanceof UserError
      ? error.message
      : error.code === 'EADDRINUSE'
        ? 'Port already in use. Try --port 0.'
        : 'Unable to start mxchat. Check your profile, permissions and configuration.',
  )
  process.exitCode = 1
})
