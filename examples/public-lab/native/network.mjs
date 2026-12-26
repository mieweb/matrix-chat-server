import { setTimeout as delay } from 'node:timers/promises'
import { names } from '../engines.mjs'
import { hash } from '../scenarios.mjs'
import { call, networkPath } from './https.mjs'

const duration = 10 * 60 * 1000
const modes = new Set([...names, 'offline', 'slow', 'connected'])
const normal = { mode: 'connected', expiresAt: null }
const invalid = () => Object.assign(Error('Invalid network simulation'), { status: 400 })

// Each application controls its own delivery worker. Only experiment settings
// and counts cross the authenticated lab channel. Events stay in Matrix.
export function simulation(config, engine, directory, runtime) {
  const settings = new Map()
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

  async function local({ scope, mode, expiresAt }) {
    if (!/^[a-f0-9]{64}$/.test(scope)) throw invalid()
    const workspace = await directory(scope)
    if (!workspace) throw Object.assign(Error('Unavailable workspace'), { status: 404 })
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
        settings.set(scope, { mode, expiresAt: Math.min(workspace.expires, expiresAt) })
      }
    }
    const pending = await runtime(scope, workspace.expires).federation.pending()
    return { engine, ...current(scope), pending }
  }

  async function network({ space, roomId, mode, localOnly, ...extra }) {
    // matrixLab has checked this invitation and its room on the receiving host.
    if (
      Object.keys(extra).length ||
      (mode !== undefined && !modes.has(mode)) ||
      (localOnly !== undefined && (localOnly !== true || mode !== undefined))
    )
      throw invalid()
    const scope = hash(space)
    if (localOnly) {
      const status = current(scope)
      return { ...status, hosts: [{ engine, mode: status.mode, pending: null }] }
    }
    const body = { scope, mode, expiresAt: Date.now() + duration }
    const reports = await Promise.all(
      names.map(async (name) => {
        try {
          if (name === engine) return await local(body)
          return await call(config, name, networkPath, {
            method: 'PUT',
            body,
            signal: AbortSignal.timeout(5000),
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
      hosts: reports.map(({ engine, mode, pending }) => ({ engine, mode, pending })),
    }
  }

  return {
    local,
    network,
    receive,
    blocked,
    paused: (scope, destination) => blocked(scope, byServer.get(destination)),
  }
}
