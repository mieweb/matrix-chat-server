import { hash } from '../scenarios.mjs'
import { call, clientPath, membershipPath } from './https.mjs'

// The synthetic workspace owns one additional, separate room. The control
// channel chooses an action and routes the opaque room ID. Only signed
// Matrix requests carry invitations, state, history and membership changes.
const invalid = () => Object.assign(Error('Membership step unavailable'), { status: 409 })
const assert = (value) => {
  if (!value) throw invalid()
}
const steps = {
  create: ['empty'],
  invite: ['created', 'left', 'removed', 'resolved'],
  join: ['invited'],
  leave: ['joined'],
  kick: ['joined'],
  conflict: ['joined'],
}
const next = {
  create: 'created',
  invite: 'invited',
  join: 'joined',
  leave: 'left',
  kick: 'removed',
  conflict: 'resolved',
}
export const exerciseScope = (scope) => hash('membership/' + scope)
const uid = (scope, engine) => 'sc_user_' + hash(scope + '/member/' + engine).slice(0, 32)
// Each exercise has its own namespace and exactly one room. A failed create
// may already have committed before the coordinator saved the room ID.
// Read through the creator's authorized client before starting another room.
export async function exerciseRoom(chat, creator, bearer) {
  const response = await chat.handle(
    new Request('https://local' + clientPath + 'joined_rooms', {
      headers: { authorization: 'Bearer ' + bearer },
    }),
  )
  if (!response.ok) throw Error('Membership recovery unavailable')
  const { joined_rooms: ids } = await response.json()
  assert(Array.isArray(ids) && ids.length <= 1)
  return ids[0] ?? chat.federation.rooms.membership.create(creator)
}

export function membershipExercise({
  engine,
  config,
  storage,
  directory,
  runtime,
  register,
  connected,
  token,
}) {
  const active = new Set()
  const server = (name) => config.peers[name].serverName
  const user = (scope, name) => '@' + uid(scope, name) + ':' + server(name)

  async function local({ scope, action, id }, source) {
    assert(/^[a-f0-9]{64}$/.test(scope))
    const workspace = await directory(scope)
    assert(workspace)
    if (action === 'status' || Object.hasOwn(steps, action)) {
      assert(engine === 'fastify')
      return run(scope, action, workspace.expires)
    }
    if (action === 'ready') {
      assert(source === 'fastify' && connected(scope))
      return {}
    }
    // These private operations are only dispatched by the coordinator.
    assert(
      source === 'fastify' &&
        connected(scope) &&
        typeof id === 'string' &&
        id.endsWith(':' + server('fastify')),
    )
    if (action === 'register') {
      await register(id, scope, workspace.expires, true)
      return {}
    }
    const chat = runtime(exerciseScope(scope), workspace.expires, false, true)
    const members = chat.federation.rooms.membership
    const me = user(scope, engine)
    if (action === 'accept') {
      await members.join(id, me)
    } else if (action === 'depart') {
      await members.leave(id, me)
    } else if (action === 'observerFirst') {
      await chat.federation.flush(server('hono'))
    } else if (action === 'drain') {
      for (const name of ['fastify', 'hono', 'meteor'])
        if (name !== engine) await chat.federation.flush(server(name))
      assert((await chat.federation.pending()) === 0)
    } else if (action === 'inspect' || action === 'observer') {
      // Read through the same client and authorization boundary as a user.
      const bearer = await token(chat, exerciseScope(scope), uid(scope, engine))
      const base = 'https://local/_matrix/client/v3/rooms/' + encodeURIComponent(id) + '/'
      const headers = { authorization: 'Bearer ' + bearer }
      const response = await chat.handle(
        new Request(
          base +
            'state/m.room.member/' +
            encodeURIComponent(user(scope, action === 'observer' ? 'hono' : 'meteor')) +
            '?format=event',
          { headers },
        ),
      )
      if (response.status === 200) {
        const e = await response.json()
        return { member: e.content.membership, id: e.event_id, by: e.sender }
      }
      assert(response.status === 403 || response.status === 404)
      return {
        denied: true,
        invited: (await members.invites(me)).some((item) => item.room_id === id),
      }
    } else throw invalid()
    return {}
  }
  function on(host, body) {
    return engine === host
      ? local(body, engine)
      : call(config, host, membershipPath, { method: 'PUT', body })
  }
  async function run(scope, action, expires) {
    const key = 'native/' + scope + '/membership'
    const read = async () => {
      const row = await storage.read(key)
      return { version: row?.version ?? 0, state: row ? JSON.parse(row.data) : { stage: 'empty' } }
    }
    if (action === 'status') return (await read()).state
    assert(!active.has(scope) && connected(scope))
    active.add(scope)
    try {
      let { version, state } = await read()
      assert(steps[action]?.includes(state.stage))
      // A restarted host may have forgotten a partition that its peers
      // still enforce. Verify all links before committing any change.
      await Promise.all(['hono', 'meteor'].map((host) => on(host, { scope, action: 'ready' })))
      const chat = runtime(exerciseScope(scope), expires, false, true)
      const members = chat.federation.rooms.membership
      const creator = user(scope, 'fastify')
      const sam = user(scope, 'meteor')
      // Keep the ID on a failed setup so a retry can resume the same room.
      if (action === 'create' && !state.roomId) {
        const bearer = await token(chat, exerciseScope(scope), uid(scope, 'fastify'))
        state.roomId = await exerciseRoom(chat, creator, bearer)
        assert(await storage.compareAndSwap(key, version++, JSON.stringify(state)))
      }
      let outcome
      const id = state.roomId
      const step = (host, command) => on(host, { scope, id, action: command })
      if (action === 'create') {
        for (const host of ['fastify', 'hono', 'meteor']) await step(host, 'register')
        // A previous attempt may have committed the remote join before its
        // acknowledgement was lost. Resume that join, never replace it.
        if ((await step('fastify', 'observer')).member !== 'join')
          await members.invite(id, creator, user(scope, 'hono'))
        await step('hono', 'accept')
      } else {
        if (action === 'invite') await members.invite(id, creator, sam)
        if (action === 'join') await step('meteor', 'accept')
        if (action === 'leave' || action === 'conflict') await step('meteor', 'depart')
        if (
          (action === 'kick' || action === 'conflict') &&
          (await step('fastify', 'inspect')).member !== 'leave'
        )
          await members.kick(id, creator, sam)
        // This room has no background sender. Both decisions commit against
        // the same parents before either host can see the other's change.
        // Hono sees the departure first. Fastify already has its own kick.
        if (action === 'conflict') await step('meteor', 'observerFirst')
        await step(action === 'leave' ? 'meteor' : 'fastify', 'drain')
        if (action === 'conflict') await step('meteor', 'drain')
        const [alex, jordan, remote] = await Promise.all(
          ['fastify', 'hono', 'meteor'].map((name) => step(name, 'inspect')),
        )
        assert(alex.id && alex.id === jordan.id)
        if (action === 'invite') assert(alex.member === 'invite' && remote.denied && remote.invited)
        if (action === 'join') assert(alex.member === 'join' && remote.id === alex.id)
        if (action === 'kick' || action === 'leave' || action === 'conflict')
          assert(alex.member === 'leave' && remote.denied && !remote.invited)
        if (action === 'conflict') {
          assert(alex.by === creator || alex.by === sam)
          outcome = alex.by === creator ? 'kick' : 'leave'
        }
      }
      const result = { stage: next[action], roomId: id, ...(outcome && { outcome }) }
      assert(await storage.compareAndSwap(key, version, JSON.stringify(result)))
      return result
    } finally {
      active.delete(scope)
    }
  }
  function request({ space, roomId, membership, ...extra }) {
    assert(
      !Object.keys(extra).length &&
        typeof membership === 'string' &&
        (membership === 'status' || Object.hasOwn(steps, membership)),
    )
    return on('fastify', { scope: hash(space), action: membership })
  }
  return { local, request }
}
