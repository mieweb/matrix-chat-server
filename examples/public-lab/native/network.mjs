import { setTimeout as delay } from 'node:timers/promises'
import { RECONFIRM } from '@mieweb/matrix-chat-server/revisions'
import { names } from '../engines.mjs'
import { hash } from '../scenarios.mjs'
import { call, networkPath } from './https.mjs'

const duration = 10 * 60 * 1000
const modes = new Set([...names, 'offline', 'slow', 'gap', 'connected'])
const normal = { mode: 'connected', expiresAt: null }
const invalid = () => Object.assign(Error('Invalid network simulation'), { status: 400 })

// Each application controls its own delivery worker. Only experiment settings
// and counts cross the authenticated lab channel. Events stay in Matrix.
export function simulation(config, engine, directory, runtime) {
  const settings = new Map()
  const repairs = new Map()
  const byServer = new Map(names.map((name) => [config.peers[name].serverName, name]))
  function current(scope) {
    const value = settings.get(scope)
    if (value?.expiresAt > Date.now()) return value
    settings.delete(scope)
    return normal
  }
  function blocked(scope, remote) {
    if (remote === engine) return false
    const { mode } = current(scope)
    return mode === 'offline' || mode === engine || mode === remote
  }

  // An in-flight send can reach the receiver after the sender has started
  // isolating. Recheck at receipt, including after simulated latency.
  async function receive(scope, origin) {
    const name = byServer.get(origin)
    if (!name) return // The Matrix endpoint authenticates the signed origin.
    if (current(scope).mode === 'slow') await delay(3000)
    if (blocked(scope, name)) throw Object.assign(Error('Link paused'), { status: 503 })
  }

  // A single synthetic delivery is acknowledged by a disposable instance
  // after normal Matrix verification. Never swallow a redaction or state.
  async function deliver(scope, body, handle) {
    await receive(scope, body.origin)
    const test = current(scope)
    const event = body.pdus[0]
    if (
      engine !== 'meteor' ||
      test.mode !== 'gap' ||
      test.roomId !== event?.room_id ||
      test.missed ||
      body.pdus.length !== 1 ||
      event.state_key !== undefined ||
      !['m.room.message', RECONFIRM].includes(event.type)
    )
      return handle(false)
    if (test.inFlight) throw Object.assign(Error('Delivery pending'), { status: 503 })
    test.inFlight = true
    try {
      const response = await handle(true)
      // Restoring the network while verification is running cancels the
      // exercise. Let the sender retry into the real store in that case.
      if (current(scope) !== test) throw Object.assign(Error('Test cancelled'), { status: 503 })
      if (response.ok) test.missed = true
      return response
    } finally {
      test.inFlight = false
    }
  }

  async function recover(scope, roomId, federation) {
    const key = scope + '/' + roomId
    if (repairs.has(key)) return repairs.get(key)
    const work = async () => {
      let recovered = 0
      for (const [destination, partner] of byServer) {
        if (partner === engine) continue
        if (current(scope).mode !== 'connected') throw invalid()
        recovered += await federation.rooms.repair(roomId, destination)
      }
      return recovered
    }
    const task = work().finally(() => repairs.delete(key))
    repairs.set(key, task)
    return task
  }

  async function local({ scope, roomId, mode, expiresAt, repair }) {
    if (!/^[a-f0-9]{64}$/.test(scope)) throw invalid()
    const workspace = await directory(scope)
    if (!workspace) throw Object.assign(Error('Unavailable workspace'), { status: 404 })
    if ((mode === 'gap' || repair) && !workspace.rooms.some((room) => room.id === roomId))
      throw invalid()
    if (mode !== undefined) {
      if (!modes.has(mode)) throw invalid()
      if (mode === 'connected') settings.delete(scope)
      else {
        if (
          !Number.isSafeInteger(expiresAt) ||
          expiresAt > Date.now() + duration ||
          expiresAt <= Date.now()
        )
          throw invalid()
        // The active-workspace index already limits the number of valid scopes.
        for (const key of settings.keys()) current(key)
        settings.set(scope, { mode, roomId, expiresAt: Math.min(workspace.expires, expiresAt) })
      }
    }
    const { federation } = runtime(scope, workspace.expires)
    const recovered = repair ? await recover(scope, roomId, federation) : undefined
    const pending = await federation.pending()
    const test = current(scope)
    return {
      engine,
      mode: test.mode,
      expiresAt: test.expiresAt,
      pending,
      recovered,
      ...(test.mode === 'gap' && { gapHere: test.roomId === roomId, missed: !!test.missed }),
    }
  }

  async function network({ space, roomId, mode, localOnly, repair, ...extra }) {
    // matrixLab has checked this invitation and its room on the receiving host.
    if (
      Object.keys(extra).length ||
      (repair !== undefined &&
        (repair !== true || mode !== undefined || localOnly !== undefined)) ||
      (mode !== undefined && !modes.has(mode)) ||
      (localOnly !== undefined && (localOnly !== true || mode !== undefined))
    )
      throw invalid()
    const scope = hash(space)
    if (repair && current(scope).mode !== 'connected')
      throw Object.assign(Error('Restore network first'), { status: 409 })
    if (localOnly) {
      const { mode, expiresAt } = current(scope)
      return { mode, expiresAt, hosts: [{ engine, mode, pending: null }] }
    }
    const body = { scope, roomId, mode, repair, expiresAt: Date.now() + duration }
    const reports = await Promise.all(
      names.map(async (name) => {
        try {
          if (name === engine) return await local(body)
          return await call(config, name, networkPath, {
            method: 'PUT',
            body,
            signal: AbortSignal.timeout(repair ? 18000 : 5000),
          })
        } catch {
          return { engine: name, mode: 'unavailable', pending: null }
        }
      }),
    )
    const first = reports[0]
    const consistent = reports.every(
      (r) => r.mode === first.mode && r.expiresAt === first.expiresAt && r.pending !== null,
    )
    return {
      ...(consistent
        ? { mode: first.mode, expiresAt: first.expiresAt }
        : { mode: 'mixed', expiresAt: null }),
      ...(first.mode === 'gap' && {
        gapHere: first.gapHere,
        missed: reports.some((r) => r.missed),
      }),
      ...(repair && {
        recovered: reports.every((r) => Number.isSafeInteger(r.recovered))
          ? reports.reduce((total, r) => total + r.recovered, 0)
          : null,
      }),
      hosts: reports.map(({ engine, mode, pending }) => ({ engine, mode, pending })),
    }
  }

  return {
    local,
    connected: (scope) => current(scope).mode === 'connected',
    network,
    receive,
    deliver,
    blocked,
    paused: (scope, destination) => blocked(scope, byServer.get(destination)),
  }
}
