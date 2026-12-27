import { MatrixError } from '../errors.js'
import type { sessions } from '../identity.js'
import type { Storage } from '../storage.js'
import { payload } from '../request.js'
import { connection, serverKeyPath, type Peer } from './transport.js'
import { authenticate, publicKey, serverKeys, type Signer } from './signing.js'
import { devices, userParts } from './devices.js'

const profilePath = '/_matrix/federation/v1/query/profile'
const fields = ['displayname', 'avatar_url', 'm.tz'] as const
type Profile = Partial<Record<(typeof fields)[number], string>>
export interface FederationOptions {
  signer: Signer
  peers: readonly Peer[]
  /** Explicitly select the public profile fields this partner may see. */
  profile?: (localId: string, origin: string) => Profile | null | Promise<Profile | null>
  /** Optional test subset. Allow only explicitly named application events. */
  deviceTypes?: readonly string[]
}

const denied = () => new MatrixError(403, 'M_FORBIDDEN', 'Federation access denied')
const unknown = () => new MatrixError(404, 'M_UNRECOGNIZED', 'Unknown federation endpoint')

function publicFields(profile: Profile, field?: string | null) {
  const result: Profile = {}
  for (const k of fields) {
    const value = profile[k]
    if ((field == null || k === field) && typeof value === 'string') result[k] = value
  }
  return result
}

export function federation(
  name: string,
  storage: Storage,
  accounts: Pick<ReturnType<typeof sessions>, 'isActive' | 'activeUntil'>,
  config: FederationOptions,
) {
  if (!config || !Array.isArray(config.peers) || !config.peers.length || !config.signer)
    throw new Error('Expected a signing identity and explicit federation peers')
  const signer = { ...config.signer }
  const key = publicKey(signer)
  const peers = new Map<string, ReturnType<typeof connection>>()
  for (const item of config.peers) {
    if (peers.has(item.serverName)) throw new Error('Duplicate federation peer')
    peers.set(item.serverName, connection(name, signer, item))
  }
  const peer = (server: string) => {
    const target = peers.get(server)
    if (!target) throw denied()
    return target
  }
  // Never place private key material in the room store. Refuse a new
  // signing identity after a restore unless rotation was explicitly handled.
  const binding = name + '/federation/identity'
  const expected = JSON.stringify({ keyId: signer.keyId, publicKey: key })
  async function ready() {
    const row = await storage.read(binding)
    if (!row && (await storage.compareAndSwap(binding, 0, expected))) return
    if ((row ?? (await storage.read(binding)))?.data !== expected)
      throw new Error('Federation signing identity mismatch')
  }

  const device = devices(storage, name, config.deviceTypes ?? [], peer, accounts.activeUntil, ready)
  async function verifyPeer(destination: string) {
    await ready()
    await peer(destination).verifyPeer()
  }
  async function queryProfile(userId: string) {
    const remote = peer(userParts(userId).server)
    await ready()
    const response = await remote.signed(profilePath + '?user_id=' + encodeURIComponent(userId))
    return publicFields(response)
  }
  async function route(request: Request, url: URL) {
    const { method } = request
    const { pathname, searchParams } = url
    if (method === 'GET' && pathname === serverKeyPath) {
      await ready()
      return serverKeys(name, signer, Date.now() + 24 * 60 * 60 * 1000)
    }
    if (method === 'GET' && pathname === '/_matrix/federation/v1/version')
      return { server: { name: 'mieweb-matrix-chat-server' } }
    const transaction =
      method === 'PUT' &&
      /^\/_matrix\/federation\/v1\/send\/([a-zA-Z0-9_.~-]{1,255})$/.exec(pathname)
    if (!transaction && !(method === 'GET' && pathname === profilePath)) throw unknown()
    const content = transaction ? await payload(request) : undefined
    const uri = request.url.slice(url.origin.length)
    const origin = authenticate(
      request.headers.get('authorization'),
      { method, uri, destination: name, content },
      (server, id) => {
        const remote = peers.get(server)
        return remote?.keyId === id ? remote.publicKey : undefined
      },
    )
    await ready()
    if (transaction && content) return device.receive(origin, transaction[1], content)
    if (
      !config.profile ||
      searchParams.getAll('user_id').length !== 1 ||
      searchParams.getAll('field').length > 1
    )
      throw denied()
    const { id, server } = userParts(searchParams.get('user_id'))
    if (server !== name || !(await accounts.isActive(id))) throw denied()
    const record = await config.profile(id, origin)
    if (!record) throw denied()
    return publicFields(record, searchParams.get('field'))
  }
  const enabled = config.deviceTypes?.length
  return {
    api: {
      ready,
      verifyPeer,
      queryProfile,
      async flush(destination: string) {
        await ready()
        return device.flush(destination)
      },
    },
    route,
    devices: enabled ? device : undefined,
  }
}
