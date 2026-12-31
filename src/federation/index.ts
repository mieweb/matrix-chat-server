import { identityCheck } from './restore.js'
import { requestLimits, type FederationLimits } from './limits.js'
import { membershipPath } from './membership.js'
import { historyPath } from './history.js'
import { sharedRooms } from './shared-rooms.js'
import { deliveryBatchSize, outbox, queuedIds } from './outbox.js'
import { eventId } from './pdu.js'
import type { PushHook } from '../notifications.js'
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
  /** Reject a missing public binding after initial provisioning. */
  requireExistingIdentity?: boolean
  peers: readonly Peer[]
  /** Local request budgets and an optional cross-worker admission check. */
  limits?: FederationLimits
  /** Explicitly select the public profile fields this partner may see. */
  profile?: (localId: string, origin: string) => Profile | null | Promise<Profile | null>
  /** Optional test subset. Allow only explicitly named application events. */
  deviceTypes?: readonly string[]
  /** Explicitly allow the host to install signed, fixed-membership v11 rooms. */
  rooms?: boolean
  /** Separate opt-in for new invite-only rooms on pinned partner servers. */
  dynamicMembership?: boolean
  /** Optional additional restriction on authorized peer history reads. */
  allowHistory?: (roomId: string, origin: string) => boolean | Promise<boolean>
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
  push?: PushHook,
) {
  // A dynamic room can have local history before its first invitation.
  // An empty allowlist authorizes no network peers, including for backfill.
  if (
    !config ||
    !Array.isArray(config.peers) ||
    (!config.peers.length && !(config.rooms === true && config.dynamicMembership === true)) ||
    !config.signer
  )
    throw new Error('Expected a signing identity and explicit federation peers')
  const limits = requestLimits(config.limits)
  const { allowHistory, profile } = config
  if (
    (allowHistory !== undefined && typeof allowHistory !== 'function') ||
    (profile !== undefined && typeof profile !== 'function')
  )
    throw new Error('Invalid federation access policy')
  async function checkHistory(room: string, origin: string) {
    if (!allowHistory) return
    try {
      if ((await allowHistory.call(config, room, origin)) === true) return
    } catch {
      // Never reflect exceptions from a host permission service.
    }
    throw denied()
  }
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
  const { requireExistingIdentity = false } = config
  const ready = identityCheck(
    name,
    storage,
    { keyId: signer.keyId, publicKey: key },
    requireExistingIdentity,
  )

  if (config.dynamicMembership && config.rooms !== true)
    throw new Error('Dynamic membership requires room federation')
  const shared =
    config.rooms === true
      ? sharedRooms(
          name,
          storage,
          signer,
          peer,
          accounts.isActive,
          ready,
          push,
          config.dynamicMembership === true,
        )
      : undefined
  function queue(destination: string) {
    const target = peer(destination)
    if (target.verifyOnly) throw denied()
    return outbox(storage, name, destination, async (id, body) => {
      const pdu = Array.isArray(body.pdus) && body.pdus[0]
      if (pdu ? !shared : !Array.isArray(body.edus) || !device.allows(body.edus[0]?.content?.type))
        throw denied()
      if (pdu && shared) {
        const cancelledBy = await shared.cancelledBy(destination, pdu)
        if (cancelledBy) return { cancelledBy }
      }
      const reply = await target.signed('/_matrix/federation/v1/send/' + id, body)
      const receipts = reply.pdus
      const invalidReceipt = () => new MatrixError(502, 'M_UNKNOWN', 'Invalid federation receipt')
      if (
        !receipts ||
        typeof receipts !== 'object' ||
        Array.isArray(receipts) ||
        Object.keys(receipts).length !== (pdu ? 1 : 0)
      )
        throw invalidReceipt()
      if (pdu) {
        const result = (receipts as Record<string, unknown>)[eventId(pdu)]
        if (!result || typeof result !== 'object' || Array.isArray(result) || 'error' in result)
          throw invalidReceipt()
      }
    })
  }
  const device = devices(
    storage,
    name,
    config.deviceTypes ?? [],
    queue,
    accounts.activeUntil,
    ready,
  )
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
    const header = request.headers.get('authorization')
    const uri = request.url.slice(url.origin.length)
    if (Buffer.byteLength(uri) > 8192 || Buffer.byteLength(header ?? '') > 4096)
      throw new MatrixError(413, 'M_TOO_LARGE', 'Federation request metadata too large')
    const { pathname, searchParams } = url
    if (method === 'GET' && pathname === serverKeyPath)
      return limits.public(async () => {
        await ready()
        return serverKeys(name, signer, Date.now() + 24 * 60 * 60 * 1000)
      })
    if (method === 'GET' && pathname === '/_matrix/federation/v1/version')
      return limits.public(async () => ({ server: { name: 'mieweb-matrix-chat-server' } }))
    const transaction =
      method === 'PUT' &&
      /^\/_matrix\/federation\/v1\/send\/([a-zA-Z0-9_.~-]{1,255})$/.exec(pathname)
    const history = shared && historyPath(method, pathname)
    const change = shared?.dynamic && membershipPath(method, pathname)
    if (!change && !history && !transaction && !(method === 'GET' && pathname === profilePath))
      throw unknown()
    const content = transaction || (change && method === 'PUT') ? await payload(request) : undefined
    const origin = authenticate(
      header,
      { method, uri, destination: name, content },
      (server, id) => {
        const remote = peers.get(server)
        return remote?.keyId === id && !remote.verifyOnly ? remote.publicKey : undefined
      },
    )
    const operation = transaction
      ? 'transaction'
      : history
        ? 'history'
        : change
          ? 'membership'
          : 'profile'
    return limits.signed(origin, operation, async () => {
      await ready()
      if (shared?.dynamic && change) {
        if (change.action === 'send_join') await checkHistory(change.id, origin)
        return shared.dynamic.route(origin, change, searchParams, content)
      }
      if (shared && history) {
        await checkHistory(history.roomId, origin)
        return shared.history(origin, history.roomId, history.kind, searchParams)
      }
      if (transaction && content) {
        if (shared && Array.isArray(content.pdus) && content.pdus.length)
          return shared.receive(origin, transaction[1], content)
        return device.receive(origin, transaction[1], content)
      }
      if (
        !profile ||
        searchParams.getAll('user_id').length !== 1 ||
        searchParams.getAll('field').length > 1
      )
        throw denied()
      const { id, server } = userParts(searchParams.get('user_id'))
      if (server !== name || !(await accounts.isActive(id))) throw denied()
      try {
        const record = await profile.call(config, id, origin)
        if (record) return publicFields(record, searchParams.get('field'))
      } catch {
        // Treat unavailable profile information the same as a private record.
      }
      throw denied()
    })
  }
  // A cancelled transaction consumes one slot but has no remote receipt.
  // Let workers tell a full batch from a short one without counting it as sent.
  async function flushBatch(destination: string) {
    await ready()
    const pending = queue(destination)
    const batch = await pending.drain()
    if (shared && batch.processed < deliveryBatchSize) {
      await shared.transfer(destination, pending)
      const next = await pending.drain(deliveryBatchSize - batch.processed)
      batch.processed += next.processed
      batch.sent += next.sent
    }
    return { ...batch, full: batch.processed === deliveryBatchSize }
  }

  const enabled = config.deviceTypes?.length
  return {
    beforeRecovery: requireExistingIdentity ? ready : undefined,
    api: {
      ready,
      verifyPeer,
      queryProfile,
      rooms: shared?.api,
      // Count each outstanding delivery once, including a room event that
      // has been copied into the FIFO but not yet removed from the room.
      async pending() {
        await ready()
        const staged = await shared?.pending()
        const ids = await queuedIds(storage, name)
        for (const id of staged ?? []) ids.add(id)
        return ids.size
      },
      flushBatch,
      async flush(destination: string) {
        return (await flushBatch(destination)).sent
      },
    },
    route,
    shared,
    devices: enabled ? device : undefined,
  }
}
