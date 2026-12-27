import { createHash, randomBytes } from 'node:crypto'
import { MatrixError } from '../errors.js'
import type { Content } from '../model.js'
import type { Storage } from '../storage.js'
import { localUserId } from '../identity.js'
import { canonical } from './signing.js'
import { outbox } from './outbox.js'
import type { connection } from './transport.js'

const bad = () => new MatrixError(400, 'M_INVALID_PARAM', 'Unsupported device transaction')
const denied = () => new MatrixError(403, 'M_FORBIDDEN', 'Device transaction not allowed')
const digest = (...parts: string[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('base64url')

function object(v: unknown): v is Content {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}
export function userParts(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('@')) throw bad()
  const separator = value.indexOf(':')
  if (separator < 2) throw bad()
  const id = value.slice(1, separator)
  const server = value.slice(separator + 1)
  localUserId(id, server)
  return { id, server }
}

// The pilot supports one explicitly addressed device, no wildcard fan-out.
function recipient(messages: unknown) {
  if (!object(messages) || Object.keys(messages).length !== 1) throw bad()
  const [[user, targets]] = Object.entries(messages)
  if (!object(targets) || Object.keys(targets).length !== 1) throw bad()
  const [[device, content]] = Object.entries(targets)
  if (!device || device === '*' || device.length > 255 || !object(content)) throw bad()
  return { user, device, content, ...userParts(user) }
}

interface Pending {
  cursor: string
  user: string
  device: string
  expires: number
  event: Content
}
interface Inbox {
  receipts: string[]
  acknowledged: string[]
  messages: Pending[]
}

export function devices(
  storage: Storage,
  serverName: string,
  allowedTypes: readonly string[],
  peer: (name: string) => ReturnType<typeof connection>,
  activeUntil: (user: string, device: string) => Promise<number | undefined>,
  ready: () => Promise<void>,
) {
  if (
    !Array.isArray(allowedTypes) ||
    allowedTypes.some(
      (t) =>
        typeof t !== 'string' || !/^[a-z0-9_]+(?:[.][a-z0-9_-]+)+$/i.test(t) || t.startsWith('m.'),
    )
  )
    throw new Error('Expected explicit application device event types')
  const types = new Set(allowedTypes)
  const inbox = serverName + '/federation/inbox'
  function queue(destination: string) {
    const target = peer(destination)
    return outbox(storage, serverName, destination, async (id, body) => {
      // A deployment may have withdrawn a type since the host queued it.
      if (!Array.isArray(body.edus) || !types.has(body.edus[0]?.content?.type)) throw denied()
      const reply = await target.signed('/_matrix/federation/v1/send/' + id, body)
      if (!object(reply.pdus) || Object.keys(reply.pdus).length)
        throw new MatrixError(502, 'M_UNKNOWN', 'Invalid federation receipt')
    })
  }
  async function enqueue(user: string, device: string, type: string, txn: string, body: Content) {
    if (!types.has(type)) throw denied()
    if (!txn || txn.length > 255) throw bad()
    const { server } = recipient(body.messages)
    // An invalid payload must never block delivery of the next transaction.
    try {
      canonical(body.messages)
    } catch {
      throw bad()
    }
    const id = digest(user, device, type, txn).slice(0, 32)
    await ready()
    await queue(server).enqueue(id, {
      edu_type: 'm.direct_to_device',
      content: {
        sender: user,
        type,
        message_id: id,
        messages: body.messages,
      },
    })
    return {}
  }

  // The receipt and the message share one atomic commit. A lost HTTP response
  // or a replay in a different envelope cannot deliver a second copy.
  async function update<T>(edit: (box: Inbox) => { result: T; write: boolean }) {
    for (let i = 0; i < 12; i++) {
      const row = await storage.read(inbox)
      const box: Inbox = row
        ? JSON.parse(row.data)
        : { receipts: [], acknowledged: [], messages: [] }
      const { result, write } = edit(box)
      if (!write) return result
      const data = JSON.stringify(box)
      if (box.receipts.length > 2048 || Buffer.byteLength(data) > 8 * 1024 * 1024)
        throw new MatrixError(507, 'M_RESOURCE_LIMIT_EXCEEDED', 'Federation inbox is full')
      if (await storage.compareAndSwap(inbox, row?.version ?? 0, data)) return result
    }
    throw new MatrixError(503, 'M_UNKNOWN', 'Concurrent device writes, retry later')
  }

  async function receive(origin: string, txn: string, body: Content) {
    if (body.origin !== origin) throw denied()
    if (
      !Number.isSafeInteger(body.origin_server_ts) ||
      !Array.isArray(body.pdus) ||
      body.pdus.length ||
      !Array.isArray(body.edus) ||
      body.edus.length !== 1
    )
      throw bad()
    const [edu] = body.edus
    if (edu?.edu_type !== 'm.direct_to_device' || !object(edu.content)) throw bad()
    const { sender, message_id, type, messages } = edu.content
    if (typeof message_id !== 'string' || !message_id || [...message_id].length > 32) throw bad()
    const { user, device, content, server } = recipient(messages)
    if (userParts(sender).server !== origin || server !== serverName || !types.has(type))
      throw denied()
    const tx = digest('txn', origin, txn)
    const message = digest('message', origin, message_id)
    const expires = await activeUntil(user, device)
    await update((box) => {
      if (box.receipts.includes(tx) || box.receipts.includes(message))
        return { result: null, write: false }
      box.receipts.push(tx, message)
      box.messages = box.messages.filter((item) => item.expires > Date.now())
      if (expires)
        box.messages.push({
          cursor: randomBytes(24).toString('base64url'),
          user,
          device,
          expires,
          event: { sender, type, content },
        })
      return { result: null, write: true }
    })
    return { pdus: {} }
  }

  // Only the same authenticated device can acknowledge its pending messages.
  async function read(user: string, device: string, after?: string) {
    await ready()
    return update((box) => {
      const mine = (m: Pending) => m.device === device && m.user === user
      let write = false
      if (after) {
        // A cursor is returned only with the last message in a batch. Bind
        // acknowledgements to that device and tolerate a lost sync response.
        const ack = digest(user, device, after)
        if (!box.acknowledged.includes(ack)) {
          const end = box.messages.findIndex((m) => mine(m) && m.cursor === after)
          if (end === -1) throw bad()
          box.messages = box.messages.filter((m, i) => i > end || !mine(m))
          box.acknowledged.push(ack)
          write = true
        }
      }
      const records = box.messages.filter((m) => mine(m) && m.expires > Date.now()).slice(0, 100)
      return {
        write,
        result: { events: records.map((m) => m.event), next: records.at(-1)?.cursor ?? after },
      }
    })
  }
  return { enqueue, receive, read, flush: (destination: string) => queue(destination).flush() }
}
