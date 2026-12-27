import React, { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { MessagesSquare, RotateCcw } from 'lucide-react'
import { Conversation } from './conversation.jsx'
import {
  CopyLink,
  guestFor,
  HostPicker,
  roomUrl,
  Tools,
  TransportLink,
  transportLabel,
} from './tools.jsx'
import { names, NetworkNotice, useNetwork } from './network.jsx'
import { connect, labPath, openLab } from './client.mjs'

const root = createRoot(document.getElementById('root'))
if (location.pathname.startsWith('/matrix')) {
  root.render(
    <main className="demo d-missing d-loading" role="status">
      <div className="d-brand">
        <span>
          <MessagesSquare size={21} />
        </span>
        SuperChat
      </div>
      <h1>{location.hash ? 'Opening your shared chat…' : 'Preparing sample chats…'}</h1>
      <div className="d-progress" aria-hidden="true" />
      <p>
        {location.hash
          ? 'Checking your invitation…'
          : 'Setting up the rooms can take a few minutes. Keep this tab open.'}
      </p>
    </main>,
  )
}
const requestedTransport =
  new URLSearchParams(location.search).get('transport') === 'bridge' ? 'bridge' : 'matrix'
let missingInvitation = false
const lab = await openLab(requestedTransport).catch((error) => {
  missingInvitation = error.cause === 'missing-invitation'
  return null
})
const { rooms, serverName, space, transport = requestedTransport } = lab ?? {}
const fragment = space ? '#' + space + '/' : '#'
const roleKey = space ? 'demo-actor-' + space : 'demo-actor'
const currentRoom = () => rooms.find((r) => fragment + r.id === location.hash)
function roleFor(room, id) {
  return (
    room.people.find((p) => p.id === id)?.id ??
    room.people.find((p) => p.id === 'sam')?.id ??
    room.people[0].id
  )
}
// The archive permits ASCII aliases with uppercase letters. Keep those distinct.
function mxid(id) {
  const local =
    id === id.toLowerCase()
      ? id
      : '=' + Array.from(id, (c) => c.charCodeAt(0).toString(16)).join('')
  return '@' + local + ':' + serverName
}

function LabConversation({ room, actor }) {
  const network = useNetwork(lab, room, actor)
  const open = useCallback((signal) => connect(room.id, actor, signal, space), [room.id, actor])
  return (
    <Conversation
      room={room}
      people={room.people.map((p) => ({ ...p, id: p.mxid ?? mxid(p.id), kind: 'human' }))}
      connect={open}
      readOnly={network.blocked}
      onConflict={() => {
        if (!network.busy) network.update()
      }}
      connectedLabel={
        network.state && network.state.mode !== 'connected' && 'Connected to ' + names[lab.engine]
      }
      tools={
        space &&
        ((messages) => (
          <Tools lab={lab} room={room} actor={actor} messages={messages} network={network} />
        ))
      }
      notice={
        <NetworkNotice
          network={network}
          href={network.blocked ? roomUrl(lab, room, actor, network.home) : undefined}
        />
      }
    />
  )
}

function freshSamples() {
  // Preserve the previous workspace in browser history for the original link.
  history.pushState(null, '', labPath(transport))
  location.reload()
}

function Share({ room, actor }) {
  return (
    <div className="d-share">
      <CopyLink lab={lab} room={room} guest={guestFor(room, actor)} />
      <button
        className="d-link"
        onClick={freshSamples}
        aria-label="Open fresh samples"
        title="Open fresh samples"
      >
        <RotateCcw size={15} /> <span>Fresh samples</span>
      </button>
    </div>
  )
}

function App() {
  const [room, setRoom] = useState(() => currentRoom() ?? rooms[0])
  // Keep synthetic roles per tab. A copied room URL never carries a session.
  const [actor, setActor] = useState(() => {
    const invited = space ? new URLSearchParams(location.search).get('as') : null
    return roleFor(room, invited ?? sessionStorage.getItem(roleKey))
  })
  useEffect(() => {
    const openRoom = () => {
      if (space && !location.hash.startsWith(fragment)) return location.reload()
      const next = currentRoom()
      if (!next) return
      setRoom(next)
      setActor((id) => roleFor(next, id))
    }
    window.addEventListener('hashchange', openRoom)
    return () => window.removeEventListener('hashchange', openRoom)
  }, [])
  useEffect(() => {
    // Consume an invitation once. Later reloads keep this tab's selected role.
    history.replaceState(null, '', (space ? labPath(transport) : '') + fragment + room.id)
    sessionStorage.setItem(roleKey, actor)
  }, [room.id, actor])
  return (
    <main className="demo">
      <header className="d-header">
        <div className="d-brand">
          <span>
            <MessagesSquare size={21} />
          </span>
          SuperChat <small>{space ? transportLabel(lab) : 'Matrix'}</small>
        </div>
        <label>
          Scenario
          <select
            value={room.id}
            onChange={(e) => {
              const next = rooms.find((r) => r.id === e.target.value)
              setRoom(next)
              setActor(roleFor(next, actor))
            }}
          >
            {rooms.map((r) => (
              <option key={r.id} value={r.id}>
                {r.title}
              </option>
            ))}
          </select>
        </label>
        <label>
          Act as
          <select
            value={actor}
            title={room.people.find((p) => p.id === actor)?.mxid}
            onChange={(e) => setActor(e.target.value)}
          >
            {room.people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {space && (
          <>
            <HostPicker lab={lab} room={room} actor={actor} />
            <Share room={room} actor={actor} key={room.id} />
          </>
        )}
      </header>
      <section className="d-frame">
        <LabConversation key={room.id + actor} room={room} actor={actor} />
      </section>
      <footer className="d-footer">
        {space ? (
          <>
            Synthetic data only. Anyone with this link can play any role.{' '}
            <a className="d-link" href="/">
              Back to lab
            </a>
          </>
        ) : (
          'Local demo · Synthetic conversations only'
        )}
      </footer>
    </main>
  )
}
root.render(
  lab ? (
    <App />
  ) : (
    <main className="demo d-missing">
      <h1>
        {missingInvitation
          ? 'This invitation is no longer available'
          : 'Couldn’t open these samples'}
      </h1>
      {missingInvitation ? (
        <p>
          The room may have expired or belonged to an earlier lab. Open fresh samples, then use
          Tools → Copy invitation to share a new room.
        </p>
      ) : (
        <p>The lab may be busy. Reload to retry or open fresh samples.</p>
      )}
      <button className="d-primary" onClick={freshSamples}>
        Open fresh samples
      </button>
      {location.pathname.startsWith('/matrix') && <TransportLink transport={transport} />}
      <a className="d-link" href="/">
        Back to lab
      </a>
    </main>
  ),
)
