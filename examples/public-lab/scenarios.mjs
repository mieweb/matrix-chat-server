import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { names } from './engines.mjs'
import { CONTEXT } from '@mieweb/matrix-chat-server/revisions'
import { wire, advance } from '../replay/archive.mjs'
export const hash = (value) => createHash('sha256').update(value).digest('hex')
const convergenceTimeout = 25000
export const lifetime = 24 * 60 * 60 * 1000
const roles = new Map([
  ['alex', 'fastify'],
  ['sam', 'meteor'],
  ['jordan', 'hono'],
])

// Synthetic participants keep their own homeserver even when they use another UI.
export const home = (actor) =>
  roles.get(actor) ?? names[parseInt(hash(actor).slice(0, 2), 16) % names.length]
export const samplesFor = ([coffee, store, five, ...rest]) => [
  { ...coffee, late: 'riley' },
  {
    ...five,
    participants: [...five.participants, coffee.participants.find((p) => p.id === 'jordan')],
  },
  store,
  { ...store, title: 'Unknown context', ordinary: true, actions: store.actions.slice(0, 2) },
  { ...coffee, title: 'Offline reply', actions: coffee.actions.slice(0, 1) },
  ...rest,
]

// Before sending a dependent event on a different server, wait for the
// preceding event to arrive through federation. Never copy its payload.
export async function waitForEvent(user, id, event) {
  const deadline = Date.now() + convergenceTimeout
  for (let attempt = 1; ; attempt++) {
    try {
      await user.request('GET', ['rooms', id, 'event', event])
      return
    } catch (error) {
      if (Date.now() >= deadline || ![403, 404].includes(error.status)) throw error
      await delay(Math.min(75 * attempt, 400))
    }
  }
}

export async function replay({
  id,
  actions,
  users,
  late,
  ordinary,
  local,
  observers,
  join,
  readers,
  waitForMembers,
}) {
  const versions = new Map()
  let previous
  for (const [i, { actorId, command }] of actions.entries()) {
    const sender = users.get(actorId)
    if (actorId === late && join) {
      await join(sender)
      await waitForMembers(readers, [sender], 'join')
    }
    if (previous && previous.host !== home(actorId)) await waitForEvent(sender, id, previous.event)
    const [type, content] = wire(command, versions)
    if (ordinary && i === 1) delete content[CONTEXT]
    if (late === actorId) {
      const root = versions.get('1')
      content[CONTEXT] = [root]
      content['m.relates_to'] = { 'm.in_reply_to': { event_id: root.event_id } }
    }
    const { event_id } = await sender.request('PUT', ['rooms', id, 'send', type, 'seed-' + i], {
      body: content,
    })
    advance(versions, i + 1, command, event_id)
    previous = { event: event_id, host: home(actorId) }
  }
  if (previous)
    await Promise.all([local, ...observers].map((u) => waitForEvent(u, id, previous.event)))
}
