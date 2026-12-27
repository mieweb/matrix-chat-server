import React, { useEffect, useRef, useState } from 'react'
import { Check, Download, Files, Link2, SlidersHorizontal, Upload, X } from 'lucide-react'
import { archiveRequest, labPath } from './client.mjs'
import { Membership } from './membership.jsx'
import { names, NetworkControls } from './network.jsx'

export const guestFor = (room, actor) => room.people.find((p) => p.id !== actor) ?? room.people[0]

export function transportLabel(lab) {
  if (lab.transport === 'bridge') return 'Private bridge'
  return lab.implementation === 'typescript' ? 'Native Matrix' : 'Matrix federation'
}

export function TransportLink({ transport }) {
  const bridge = transport === 'bridge'
  return (
    <a className="d-link" href={labPath(bridge ? 'matrix' : 'bridge')}>
      {bridge ? 'Try Matrix federation' : 'Try the private bridge'}
    </a>
  )
}

export function roomUrl(lab, room, actor, engine) {
  const url = new URL(labPath(lab.transport), location.origin)
  // Only send workspace links to the three established demo hosts.
  if (Object.hasOwn(names, engine) && engine !== lab.engine) {
    url.host = 'superchat-' + engine + '.os.mieweb.org'
    url.protocol = 'https:'
    url.port = ''
  }
  url.searchParams.set('as', actor)
  url.hash = lab.space + '/' + room.id
  return url.href
}

function Backend({ value, onChange, label }) {
  return (
    <label>
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {Object.entries(names).map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  )
}

export function HostPicker({ lab, room, actor }) {
  return (
    <Backend
      label="Backend"
      value={lab.engine}
      onChange={(engine) => location.assign(roomUrl(lab, room, actor, engine))}
    />
  )
}

export function CopyLink({ lab, room, guest, engine = lab.engine, custom = false }) {
  const [copied, setCopied] = useState('')
  const link = roomUrl(lab, room, guest.id, engine)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(''), 3000)
    return () => clearTimeout(timer)
  }, [copied])
  async function copy() {
    try {
      await navigator.clipboard.writeText(link)
      setCopied(link)
    } catch {
      window.prompt('Copy room link', link)
    }
  }
  return (
    <button
      type="button"
      className="d-link"
      onClick={copy}
      aria-label={custom ? 'Copy invitation' : 'Copy room link'}
      title={'Invite as ' + guest.name + ' on ' + names[engine]}
    >
      {copied === link ? <Check size={16} /> : <Link2 size={16} />}
      <span role="status">
        {copied === link ? 'Copied' : custom ? 'Copy invitation' : 'Copy link'}
      </span>
    </button>
  )
}

function download(archive) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(archive, null, 2)], { type: 'application/json' }),
  )
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = 'superchat.json'
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function Dialog({ lab, room, actor, messages, network, close }) {
  const federated = lab.transport === 'matrix'
  const native = federated && lab.implementation === 'typescript'
  const dialog = useRef(null)
  const input = useRef(null)
  const [guest, setGuest] = useState(() => guestFor(room, actor))
  const [engine, setEngine] = useState(lab.engine)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [comparison, setComparison] = useState(null)
  const request = useRef(null)
  useEffect(() => {
    dialog.current.showModal()
    return () => request.current?.abort()
  }, [])

  async function run(action, file) {
    if (busy) return
    setError('')
    setBusy(action)
    setComparison(null)
    const controller = new AbortController()
    request.current = controller
    try {
      const result = await archiveRequest(action, lab, room.id, file, controller.signal)
      if (controller.signal.aborted) return
      if (action === 'export') download(result)
      if (action === 'compare')
        setComparison({ messages, results: result.results, checked: new Date() })
      if (action === 'import') {
        const imported = result.rooms[0]
        const role = imported.people.find((p) => p.id === actor) ?? imported.people[0]
        location.assign(roomUrl(result, imported, role.id, lab.engine))
      }
    } catch (error) {
      if (!controller.signal.aborted) setError(error.message)
    } finally {
      setBusy('')
    }
  }

  return (
    <dialog ref={dialog} className="demo-edit d-tools" onClose={close} aria-label="Chat tools">
      <header>
        <h2>Chat tools</h2>
        <button aria-label="Close tools" onClick={close}>
          <X size={17} />
        </button>
      </header>
      <p>{room.title}</p>
      <div className="d-route">
        <strong>
          {transportLabel(lab)}
          {native && ' · TypeScript'}
        </strong>
        <span>
          {names[lab.engine]} app · {lab.database}
        </span>
        <p>
          {federated ? (
            <>
              {native ? 'The TypeScript servers exchange signed room events directly. ' : ''}
              Reading from <bdi>{lab.serverName}</bdi>. Each role keeps its Matrix ID when you
              switch backends.
            </>
          ) : (
            <>
              The original backend manages the shared room on <bdi>{lab.serverName}</bdi> and copies
              it to the other backends.
            </>
          )}
        </p>
      </div>
      {native && (
        <>
          <NetworkControls network={network} />
          <Membership space={lab.space} roomId={room.id} mode={network.state?.mode} />
        </>
      )}
      <h3>Invite someone</h3>
      <div className="d-controls">
        <label>
          Guest role
          <select
            value={guest.id}
            onChange={(e) => setGuest(room.people.find((p) => p.id === e.target.value))}
          >
            {room.people.map((p) => (
              <option value={p.id} key={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <Backend label="Guest backend" value={engine} onChange={setEngine} />
        <CopyLink lab={lab} room={room} guest={guest} engine={engine} custom />
      </div>
      <p>The link opens this room with a starting role. Anyone with the link can switch roles.</p>

      <h3>Archive and comparison</h3>
      <div className="d-controls">
        <button disabled={!!busy} onClick={() => run('export')}>
          <Download size={15} />
          Export
        </button>
        <input
          hidden
          ref={input}
          type="file"
          aria-label="Import archive"
          accept=".json,application/json"
          onChange={(e) => {
            const file = e.target.files[0]
            e.target.value = ''
            if (file) run('import', file)
          }}
        />
        <button disabled={!!busy} onClick={() => input.current.click()}>
          <Upload size={15} />
          Import
        </button>
        <button disabled={!!busy} onClick={() => run('compare')}>
          <Files size={15} />
          Compare all
        </button>
      </div>
      <p>Import opens a new copy from a superchat/v1 JSON file. Use synthetic messages only.</p>
      <p>
        {federated
          ? 'Compare all checks the event IDs, edits and reconfirmations on each homeserver.'
          : 'Compare all replays the archive on each database and checks the sequence of actions.'}
      </p>
      {busy && <p role="status">Working…</p>}
      {error && (
        <p className="d-error" role="alert">
          {error}
        </p>
      )}
      {comparison?.messages === messages && (
        <p>
          Compared at {comparison.checked.toLocaleTimeString()}. Choose Compare all again to
          refresh.
        </p>
      )}
      {comparison &&
        (comparison.messages === messages ? (
          <ul className="d-replies" aria-live="polite">
            {comparison.results.map((r) => (
              <li key={r.engine}>
                <span>
                  {names[r.engine]} · {r.database}
                  {federated && (
                    <small>
                      <bdi>{r.serverName}</bdi>
                      {r.implementation === 'typescript' && ' · TypeScript'}
                    </small>
                  )}
                </span>
                <span className={'d-state ' + (r.match ? 'reconfirmed' : 'needs_review')}>
                  {r.match ? 'Matches' : 'Different'}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p role="status">This chat changed. Compare again to see the latest results.</p>
        ))}
      <details>
        <summary>Inspector</summary>
        <p>Live message data with server times in UTC, event IDs, and revision references.</p>
        <pre tabIndex={0} aria-label="Authorized messages">
          {JSON.stringify(
            {
              engine: lab.engine,
              database: lab.database,
              transport: lab.transport,
              implementation: lab.implementation,
              serverName: lab.serverName,
              ...(federated &&
                comparison?.messages === messages && {
                  comparison: comparison.results.map(
                    ({ engine, database, serverName, implementation, match }) => ({
                      engine,
                      database,
                      serverName,
                      implementation,
                      match,
                    }),
                  ),
                }),
              roomId: room.id,
              actor,
              actorMxid: room.people.find((p) => p.id === actor)?.mxid,
              messages,
            },
            null,
            2,
          )}
        </pre>
      </details>
      <footer>
        <TransportLink transport={lab.transport} /> with fresh samples.
      </footer>
    </dialog>
  )
}

export function Tools(props) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        className="d-link d-open-tools"
        aria-label="Chat tools"
        title="Chat tools"
        onClick={() => setOpen(true)}
      >
        <SlidersHorizontal size={16} />
        <span>Tools</span>
      </button>
      {open && (
        <Dialog
          {...props}
          close={() => {
            props.network.setExpanded(false)
            setOpen(false)
          }}
        />
      )}
    </>
  )
}
