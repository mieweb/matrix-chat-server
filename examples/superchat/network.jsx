import React, { useEffect, useRef, useState } from 'react'
import { ChevronDown, Clock3, Network, RotateCcw, Unplug } from 'lucide-react'
import { networkRequest } from './client.mjs'

export const names = { hono: 'Hono', fastify: 'Fastify', meteor: 'Meteor' }
const labels = {
  connected: 'All links open',
  offline: 'All servers isolated',
  slow: '3 s delay',
  gap: 'Meteor delivery test',
  mixed: 'Partial connection',
}
function describe(mode) {
  return names[mode] ? names[mode] + ' isolated' : labels[mode]
}

function separated(mode, from, to) {
  return from !== to && ['offline', 'mixed', from, to].includes(mode)
}

// The toolbar needs only this app's policy. Query all three queues while the
// diagram is open. Don't let a slow status poll overwrite a newer action.
export function useNetwork(lab, room, actor) {
  const enabled = lab?.transport === 'matrix' && lab.implementation === 'typescript'
  const [state, setState] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [recovery, setRecovery] = useState('')
  const [expanded, setExpanded] = useState(false)
  const refresh = useRef(null)
  const space = lab?.space
  useEffect(() => {
    if (!enabled) return
    setRecovery('')
    let timer, current
    async function update(mode, inspect = false) {
      clearTimeout(timer)
      current?.abort()
      const controller = new AbortController()
      current = controller
      if (mode) {
        setBusy(true)
        setRecovery('')
        setError('')
      }
      try {
        const result = await networkRequest(
          space,
          room.id,
          mode,
          !expanded && !inspect,
          controller.signal,
        )
        if (controller.signal.aborted) return
        if (mode === 'repair') {
          const count = result.recovered
          setRecovery(
            count == null
              ? 'Some servers could not check their history. Restore all links and retry.'
              : count === 0
                ? 'No events added. Compare all to check for differences.'
                : `Recovered ${count.toLocaleString()} ${count === 1 ? 'event' : 'events'}. Compare all to verify.`,
          )
        }
        setState(result)
        setError('')
      } catch {
        if (controller.signal.aborted) return
        setError(
          mode
            ? 'Could not apply the simulation. Check the current links and try again.'
            : 'Could not check the network. Retrying…',
        )
      } finally {
        if (!controller.signal.aborted) {
          setBusy(false)
          timer = setTimeout(update, expanded ? 2000 : 4000)
        }
      }
    }
    refresh.current = update
    update()
    return () => {
      refresh.current = null
      clearTimeout(timer)
      current?.abort()
    }
  }, [enabled, space, room.id, expanded])
  const mxid = room.people.find((p) => p.id === actor)?.mxid
  const home = Object.keys(names).find((name) => mxid?.includes(':' + name + '.native.test:'))
  const blocked = !!(enabled && home && separated(state?.mode, home, lab.engine))
  return {
    state,
    error,
    busy,
    expanded,
    recovery,
    setExpanded,
    home,
    blocked,
    update: (mode) => refresh.current?.(mode, true),
  }
}

export function NetworkNotice({ network, href }) {
  const { state, blocked, home, error } = network
  if (error && !network.expanded)
    return (
      <div className="d-network-alert" role="status">
        {error}
      </div>
    )
  if (!state || state.mode === 'connected') return null
  return (
    <div className="d-network-alert" role="status">
      <Network size={15} aria-hidden="true" />
      <strong>{describe(state.mode)}</strong>
      {blocked ? (
        <span>
          Read only here.{' '}
          <a className="d-link" href={href}>
            Switch to {names[home]}
          </a>{' '}
          to write.
        </span>
      ) : (
        <span>
          {state.mode === 'slow'
            ? 'Delivery is delayed.'
            : 'Other servers may show different messages.'}
        </span>
      )}
    </div>
  )
}

const positions = { hono: [50, 21], fastify: [21, 79], meteor: [79, 79] }
const links = [
  ['hono', 'fastify'],
  ['hono', 'meteor'],
  ['fastify', 'meteor'],
]

function hostStatus(name, { pending, mode }, state) {
  if (pending === null) return 'Unavailable'
  if (mode === 'offline' || mode === name) return 'Isolated'
  if (mode === 'slow') return 'Delayed'
  if (mode === 'gap' && name === 'meteor' && state.gapHere)
    return state.missed ? '1 missed' : 'Test armed'
  return 'Online'
}

function historyHint(state) {
  if (state?.mode !== 'gap')
    return 'Simulate one lost delivery to Meteor in this room. Repair checks all three servers for missing events.'
  if (!state.gapHere) return 'The delivery test is active in another room.'
  if (state.missed)
    return 'Meteor missed one delivery. Compare all, restore the network, then repair history before sending again.'
  return 'Send one message or edit as Alex or Jordan. Meteor will acknowledge it without saving it.'
}

function Diagram({ state, busy, update }) {
  const hosts = Object.fromEntries(state.hosts.map((host) => [host.engine, host]))
  return (
    <div className="d-map" role="group" aria-label="Server links and queued deliveries">
      <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
        {links.map(([a, b]) => {
          const [x1, y1] = positions[a]
          const [x2, y2] = positions[b]
          const cut = [hosts[a], hosts[b]].some(
            (host) => host.pending === null || separated(host.mode, a, b),
          )
          return (
            <line
              key={a + b}
              x1={x1}
              y1={y1}
              x2={x2}
              y2={y2}
              className={cut ? 'cut' : state.mode === 'slow' ? 'slow' : ''}
              vectorEffect="non-scaling-stroke"
            />
          )
        })}
      </svg>
      {Object.entries(positions).map(([name, [x, y]]) => {
        const { pending } = hosts[name]
        const status = hostStatus(name, hosts[name], state)
        return (
          <button
            key={name}
            data-engine={name}
            style={{ left: x + '%', top: y + '%' }}
            disabled={busy || pending === null}
            aria-label={'Isolate ' + names[name]}
            aria-description={status + (pending === null ? '' : ', ' + pending + ' queued')}
            aria-pressed={state.mode === name}
            onClick={() => update(name)}
            className={status === 'Online' ? '' : 'paused'}
          >
            <strong>{names[name]}</strong>
            <span>{status}</span>
            {pending !== null && <span>{pending.toLocaleString()} queued</span>}
          </button>
        )
      })}
    </div>
  )
}

export function NetworkControls({ network }) {
  const { expanded, setExpanded, error, busy, state, update, recovery } = network
  return (
    <section className="d-network">
      <button
        className="d-network-toggle"
        aria-expanded={expanded}
        aria-controls="simulation"
        aria-label="Network simulation"
        onClick={() => setExpanded(!expanded)}
      >
        <Network size={16} /> Network simulation
        <span role="status">
          {busy
            ? 'Applying…'
            : error
              ? 'Unavailable'
              : state?.mode === 'connected' && state.hosts.length !== 3
                ? 'Check links'
                : state
                  ? describe(state.mode)
                  : 'Checking…'}
        </span>
        <ChevronDown size={16} />
      </button>
      <div hidden={!expanded} id="simulation">
        <p>
          Choose a server to isolate it. Everyone in this workspace can keep chatting on their own
          server.
        </p>
        {error && (
          <p className="d-error" role="alert">
            {error}
          </p>
        )}
        {state?.mode === 'mixed' && (
          <p role="status">
            The servers report different settings. Restore the network to reset all available links.
          </p>
        )}
        {state?.hosts.length === 3 ? (
          <Diagram state={state} busy={busy} update={update} />
        ) : (
          <p role="status">Checking delivery queues…</p>
        )}
        <div className="d-controls">
          <button
            disabled={busy}
            aria-pressed={state?.mode === 'offline'}
            onClick={() => update('offline')}
          >
            <Unplug size={15} /> Disconnect all
          </button>
          <button
            disabled={busy}
            aria-pressed={state?.mode === 'slow'}
            onClick={() => update('slow')}
          >
            <Clock3 size={15} /> Simulate latency
          </button>
          <button
            disabled={busy || state?.mode === 'connected'}
            onClick={() => update('connected')}
          >
            <RotateCcw size={15} /> Restore network
          </button>
        </div>
        <p>
          {state?.expiresAt
            ? 'Automatic restore at ' + new Date(state.expiresAt).toLocaleTimeString() + '.'
            : 'Simulations last 10 minutes. Latency adds a 3 s delay.'}{' '}
          Queued deliveries resume when links reopen.
        </p>
        <details open={state?.mode === 'gap' || !!recovery}>
          <summary>Missing history</summary>
          <p role="status">{recovery || historyHint(state)}</p>
          <div className="d-controls">
            <button disabled={busy || state?.mode !== 'connected'} onClick={() => update('gap')}>
              Simulate lost delivery
            </button>
            <button disabled={busy || state?.mode !== 'connected'} onClick={() => update('repair')}>
              Repair history
            </button>
          </div>
        </details>
      </div>
    </section>
  )
}
