import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createMatrixApplicationService } from '@mieweb/matrix-chat-server/application-service'
import { hash, home, samplesFor, lifetime, replay } from './scenarios.mjs'
import { validateArchive } from '../replay/archive.mjs'
import { names } from './engines.mjs'

const metadata = 'org.mieweb.superchat.sample'
const convergenceTimeout = 25000
export function federation(config, engine, storage) {
  const hosts = Object.fromEntries(
    names.map((name) => [name, createMatrixApplicationService({ ...config[name], prefix: 'sc_' })]),
  )
  if (new Set(names.map((name) => hosts[name].serverName)).size !== 3)
    throw new Error('Expected three Matrix server identities')
  const serverName = hosts[engine].serverName
  const reader = (space, name = engine) => hosts[name].user('sc_view_' + hash(space).slice(0, 32))
  const actor = (space, id) =>
    hosts[home(id)].user('sc_user_' + hash(space + '/' + id).slice(0, 32))
  const cache = (space) => 'matrix/catalog/' + hash(space).slice(0, 3)

  async function create(samples, input) {
    const sources = input ? [input] : samplesFor(samples)
    const spaces = sources.map(validateArchive)
    const nonce = randomBytes(16).toString('hex')
    // Index 2 in an old bridge link is always 0, 1 or 2.
    const space = nonce.slice(0, 2) + 'f' + nonce.slice(3)
    const users = new Map()
    for (const { participants } of spaces)
      for (const { id } of participants) users.set(id, actor(space, id))
    const local = reader(space)
    const observers = names.filter((n) => n !== engine).map((n) => reader(space, n))
    await Promise.all([local, ...observers, ...users.values()].map((u) => u.register()))
    const expires = Date.now() + lifetime
    async function provision({ title, participants, actions }, index) {
      const { late, ordinary } = input ? {} : sources[index]
      const people = participants.map((p) => ({ ...p, mxid: users.get(p.id).userId }))
      const info = { index, title, people, expires, total: spaces.length }
      const { room_id: id } = await local.request('POST', ['createRoom'], {
        body: {
          visibility: 'private',
          preset: 'private_chat',
          room_version: '11',
          name: title,
          initial_state: [{ type: metadata, state_key: '', content: info }],
        },
      })
      const join = (user) =>
        user.request('POST', ['join', id], { query: { via: serverName }, body: {} })
      // Join one observer on each server before inviting participants. A
      // successful remote join can precede the other peers learning its route.
      // Inviting from a single origin keeps the subsequent joins on one graph.
      const readers = [local, ...observers]
      const actors = people.map((p) => users.get(p.id))
      const early = actors.filter((u) => u !== users.get(late))
      async function waitForMembers(peers, members, membership) {
        await Promise.all(
          peers.map(async (peer) => {
            const deadline = Date.now() + convergenceTimeout
            while (Date.now() < deadline) {
              const { chunk } = await peer.request('GET', ['rooms', id, 'members'], {
                query: { membership },
              })
              const seen = new Set(chunk.map((event) => event.state_key))
              if (members.every((m) => seen.has(m.userId))) return
              await delay(180)
            }
            throw new Error('Matrix membership did not converge')
          }),
        )
      }
      // An invite to a local user can return before another server sees it.
      // Without this barrier the third peer can reject the subsequent join.
      async function invite(peers, members) {
        for (const user of members)
          await local.request('POST', ['rooms', id, 'invite'], { body: { user_id: user.userId } })
        await waitForMembers(peers, members, 'invite')
      }
      const connected = [local]
      for (const observer of observers) {
        await invite(connected, [observer])
        await join(observer)
        connected.push(observer)
        await waitForMembers(connected, connected, 'join')
      }
      await invite(readers, actors)
      await Promise.all(early.map(join))
      await waitForMembers(readers, early, 'join')
      await replay({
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
      })
      return { id, ...info }
    }
    // Bound simultaneous invitations and remote joins on a cold homeserver.
    const rooms = []
    for (let i = 0; i < spaces.length; i += 4) {
      rooms.push(
        ...(await Promise.all(spaces.slice(i, i + 4).map((sample, j) => provision(sample, i + j)))),
      )
    }
    await save(space, rooms)
    return { space, rooms }
  }

  // The framework database caches only the directory. A new host can rebuild
  // it from Matrix membership and room state, without contacting any app peer.
  async function save(space, rooms) {
    const key = cache(space)
    const row = await storage.read(key)
    await storage.compareAndSwap(
      key,
      row?.version ?? 0,
      JSON.stringify({ digest: hash(space), rooms }),
    )
  }
  async function open(space) {
    const cached = await storage.read(cache(space))
    const row = cached && JSON.parse(cached.data)
    let rooms = row?.digest === hash(space) && row.rooms
    if (!rooms) {
      const observer = reader(space)
      let ids
      try {
        ids = (await observer.request('GET', ['joined_rooms'])).joined_rooms
      } catch (error) {
        if ([403, 404].includes(error.status)) return
        throw error
      }
      if (!ids?.length || ids.length > 7) return
      rooms = await Promise.all(
        ids.map(async (id) => ({
          id,
          ...(await observer.request('GET', ['rooms', id, 'state', metadata])),
        })),
      )
      rooms.sort((a, b) => a.index - b.index)
      if (
        rooms.some(
          (r, i) =>
            r.total !== rooms.length ||
            r.index !== i ||
            r.people.some((p) => actor(space, p.id).userId !== p.mxid),
        )
      )
        return
      await save(space, rooms)
    }
    if (rooms.some((room) => room.expires <= Date.now())) return
    return { space, rooms }
  }
  return { create, open, serverName, reader, actor, hosts }
}
