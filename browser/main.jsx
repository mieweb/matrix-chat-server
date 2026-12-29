import React, { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowRight,
  Globe,
  LogOut,
  MessagesSquare,
  Monitor,
  Terminal,
  Users,
  X,
} from 'lucide-react'
import { createClient } from '../examples/superchat/client.mjs'
import { Conversation } from '../examples/superchat/conversation.jsx'
import { request, withRenewal } from './session.mjs'

// Consume one-time grants from the fragment before requesting any data.
// Never send a saved device credential when exchanging a login grant.
const fragment = new URLSearchParams(location.hash.slice(1))
if (location.hash) history.replaceState(null, '', '/')
const login = fragment.get('login')
const invite = fragment.get('invite')
const signInFailed = fragment.has('sign-in-failed')
const sessionEnded = 'Your session ended. Please join again.'

function Brand() {
  return (
    <div className="brand">
      <span>
        <MessagesSquare size={21} />
      </span>
      SuperChat
    </div>
  )
}

function Scope({ info, shared }) {
  return (
    <div className="scope">
      {shared || info.lan ? <Globe size={15} /> : <Monitor size={15} />}
      {shared ? 'Paired room' : info.lan ? 'Local network' : 'This device only'}
      {info.temporary && ' · Temporary'}
    </div>
  )
}

function Join({ info, credential, start, initialError, invite }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(initialError)
  const needsInvite = info.guestOnly && !invite && !credential
  const oidc = info.mode === 'oidc' && !credential
  async function submit(event) {
    event.preventDefault()
    if (busy || needsInvite) return
    setBusy(true)
    setError('')
    try {
      if (oidc) {
        const { url } = await request('oidc/start', { body: { invite: invite || undefined } })
        location.assign(url)
        return
      }
      const name = event.currentTarget.elements.name?.value.trim()
      if (name !== undefined && (!name || [...name].length > 64)) {
        setError('Choose a name between 1 and 64 characters.')
        return
      }
      await start({ name, invite: invite || undefined }, credential)
    } catch (err) {
      if (credential && invite && err.status === 401) {
        setError('Your session ended. Sign in again to use this invitation.')
        return
      }
      setError(
        invite
          ? 'Couldn’t join with this invitation. Ask the host for a new link.'
          : 'Couldn’t join the room. Check that the server is running and try again.',
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="join">
      <form onSubmit={submit}>
        <Brand />
        <h1>
          Join <bdi>#{info.room.name}</bdi>
        </h1>
        <p>
          {needsInvite
            ? signInFailed
              ? 'If the invitation expired, ask the host for a new link.'
              : 'Ask the host for an invitation to this room.'
            : invite
              ? 'Joining gives you access to earlier messages in this room.'
              : oidc
                ? 'Use your organization’s account to join this room.'
                : 'Choose how your name appears in the conversation.'}
        </p>
        {!needsInvite && (
          <>
            {!oidc && !credential && (
              <label>
                Display name
                <input
                  name="name"
                  autoFocus
                  dir="auto"
                  required
                  maxLength={128}
                  autoComplete="nickname"
                  placeholder="Your name"
                />
              </label>
            )}
            <button className="d-primary" disabled={busy}>
              {busy ? 'Opening…' : oidc ? 'Sign in' : 'Join room'} <ArrowRight size={18} />
            </button>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <Scope info={info} />
        {info.temporary && (
          <p className="warning">Messages and accounts are deleted when the server stops.</p>
        )}
      </form>
    </main>
  )
}

function ConnectTerminal({ credential }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  async function connect(event) {
    event.preventDefault()
    if (busy) return
    const input = event.currentTarget.elements.code
    const code = input.value.trim()
    if (!code) return
    setBusy(true)
    setMessage('')
    try {
      await request('terminal', { token: credential, body: { code } })
      setMessage('Approved. Return to your terminal to finish connecting.')
      setOpen(false)
    } catch {
      setMessage('Check your code or run mxchat attach for a new one.')
    } finally {
      input.value = ''
      setBusy(false)
    }
  }
  return (
    <div className="terminal">
      <button
        className="sign-out"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open)
          setMessage('')
        }}
      >
        <Terminal size={16} /> Connect terminal
      </button>
      {open && (
        <form onSubmit={connect}>
          <p>
            Enter the code from <code>mxchat invite</code>, <code>mxchat join</code> or{' '}
            <code>mxchat attach</code> in your own terminal. This gives it access as you. Never
            enter someone else’s code.
          </p>
          <label>
            One-time code
            <input
              name="code"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              required
              maxLength={128}
            />
          </label>
          <button className="d-primary" disabled={busy}>
            Approve terminal
          </button>
        </form>
      )}
      <p role="status">{message}</p>
    </div>
  )
}

function Members({ people, self, signOut, anonymous, terminalCredential }) {
  const dialog = useRef(null)
  const [show, setShow] = useState(false)
  const [error, setError] = useState('')
  async function logout() {
    if (
      anonymous &&
      !confirm(
        'Signing out will remove this anonymous identity from this browser. You may lose access to your messages. Continue?',
      )
    )
      return
    try {
      await signOut()
    } catch {
      setError('Couldn’t sign out. Check your connection and try again.')
    }
  }
  return (
    <>
      <button
        className="members"
        aria-label="Room members"
        onClick={() => {
          setShow(true)
          dialog.current.showModal()
        }}
      >
        <Users size={17} /> {people.length}
      </button>
      <dialog
        ref={dialog}
        className="demo-edit roster"
        aria-label="Room members"
        onClose={() => setShow(false)}
      >
        <button
          className="dismiss"
          aria-label="Close members"
          onClick={() => dialog.current.close()}
        >
          <X size={20} />
        </button>
        <h2>Room members</h2>
        <ul>
          {people.map((person) => (
            <li key={person.id}>
              <bdi>{person.name}</bdi>
              {person.id === self && ' (you)'}
              <small>{person.id}</small>
            </li>
          ))}
        </ul>
        {show && terminalCredential && <ConnectTerminal credential={terminalCredential} />}
        <button className="sign-out" onClick={logout}>
          <LogOut size={16} /> Sign out
        </button>
        {error && <p role="alert">{error}</p>}
      </dialog>
    </>
  )
}

function invitedRoom({ rooms, focus }) {
  return rooms.find((item) => item.shared && item.id === focus)
}

function Chat({ session, info, signOut }) {
  const initial = info.pairing && !info.guestOnly && invitedRoom(session)
  const [rooms, setRooms] = useState(session.rooms)
  const [room, setRoom] = useState(initial || session.room)
  const [members, setMembers] = useState(room.id === session.room.id ? session.people : [])
  const [sending, setSending] = useState(false)
  const hasDraft = useRef(false)
  const selected = useRef(false)
  // SuperChat clears the composer optimistically, then restores failed sends.
  const stayInRoom = useEffectEvent(() => selected.current || hasDraft.current || sending)

  useEffect(() => {
    if (!info.pairing || info.guestOnly || initial) return
    const controller = new AbortController()
    const { signal } = controller
    let timer
    // Pairing can finish after the local browser has signed in. Only follow
    // an invitation once, and never interrupt the user's choice or draft.
    async function refresh() {
      try {
        const result = await request('rooms', { signal, token: await session.getToken() })
        if (signal.aborted) return
        const target = invitedRoom(result)
        if (target) {
          setRooms(result.rooms)
          if (stayInRoom()) return
          if (!document.querySelector('dialog[open]')) {
            setMembers([])
            setRoom(target)
            return
          }
        }
      } catch (error) {
        if (error.status === 401 || error.status === 403) return
      }
      if (!signal.aborted) timer = setTimeout(refresh, 2000)
    }
    refresh()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [session, initial, info.pairing, info.guestOnly])

  const connect = useCallback(
    async (signal) =>
      createClient(room.id, session, signal, {
        async refreshMembers() {
          const result = await session.authorized((token) =>
            request('people?roomId=' + encodeURIComponent(room.id), { signal, token }),
          )
          if (!signal.aborted) setMembers(result.people)
        },
      }),
    [room.id, session],
  )
  const people = members.map(({ id, name }) => ({
    id,
    kind: 'human',
    name: members.some((p) => p.name === name && p.id !== id)
      ? name + ' · ' + id.split(':')[0].slice(-6)
      : name,
  }))
  return (
    <main className="demo private-chat">
      <header>
        <Brand />
        <Scope info={info} shared={room.shared} />
        {rooms.length > 1 && (
          <select
            aria-label="Room"
            value={room.id}
            disabled={sending}
            onChange={(event) => {
              selected.current = true
              setMembers([])
              setRoom(rooms.find((item) => item.id === event.target.value))
            }}
          >
            {rooms.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
                {item.shared ? ' (shared)' : ' (local)'}
              </option>
            ))}
          </select>
        )}
        <span className="self" dir="auto">
          {people.find((p) => p.id === session.user_id)?.name}
        </span>
        <Members
          people={people}
          self={session.user_id}
          signOut={signOut}
          anonymous={info.mode === 'anon'}
          terminalCredential={!info.guestOnly && session.credential}
        />
      </header>
      {info.temporary && (
        <p className="warning">Messages and accounts are deleted when the server stops.</p>
      )}
      <section className="d-frame">
        <Conversation
          key={room.id}
          compact
          onSendingChange={setSending}
          onDraftChange={(text) => {
            hasDraft.current = !!text
          }}
          connectedLabel={room.shared ? 'Local server connected' : undefined}
          room={{ id: room.id, title: '#' + room.name }}
          connect={connect}
          people={people}
          placeholder="Write a message…"
          empty={
            <div className="welcome">
              <MessagesSquare size={34} />
              <h2>
                Welcome to <bdi>#{room.name}</bdi>
              </h2>
              <p>Send the first message to start the conversation.</p>
            </div>
          }
        />
      </section>
    </main>
  )
}

function App({ info }) {
  const storage = info.temporary ? sessionStorage : localStorage
  // A guest can only resume in the room where the invitation was redeemed.
  const key = 'superchat/' + info.serverName + (info.guestOnly ? '/' + info.room.id : '')
  const [credential, setCredential] = useState(() => storage.getItem(key))
  const [session, setSession] = useState()
  const [invitation, setInvitation] = useState(invite)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  async function start(body, token) {
    try {
      const grant = await request('session', { token, body })
      storage.setItem(key, grant.credential)
      setInvitation(null)
      setSession(
        withRenewal(grant, () => {
          // A late response from a previous session must not remove a new login.
          if (storage.getItem(key) !== grant.credential) return
          storage.removeItem(key)
          setCredential(null)
          setSession(null)
          setError(sessionEnded)
        }),
      )
    } catch (error) {
      // The host validates the existing session before consuming an invitation.
      // Let the visitor sign in again with that same, still unused link.
      if (token && body.invite && error.status === 401) {
        storage.removeItem(key)
        setCredential(null)
      }
      throw error
    }
  }

  useEffect(() => {
    const changed = (event) => {
      if (event.key === key) location.reload()
    }
    window.addEventListener('storage', changed)
    const restore = async () => {
      try {
        if (login) await start({ login })
        else if (credential && !invite) await start({}, credential)
        else if (info.mode === 'oidc' && signInFailed)
          setError(
            info.guestOnly
              ? 'Sign-in failed. Reopen your original invitation in a new tab to try again.'
              : 'Sign-in failed. Please try again.',
          )
      } catch (err) {
        if (!login && ![401, 403].includes(err.status)) {
          setError('Couldn’t open your session. Reload to try again.')
          return
        }
        if (!login) {
          storage.removeItem(key)
          setCredential(null)
        }
        setError(login ? 'This sign-in link is no longer valid.' : sessionEnded)
      } finally {
        setLoading(false)
      }
    }
    restore()
    return () => window.removeEventListener('storage', changed)
  }, [])

  if (loading)
    return (
      <p className="opening" role="status">
        Opening room…
      </p>
    )
  if (!session)
    return (
      <Join
        info={info}
        credential={credential}
        start={start}
        initialError={error}
        invite={invitation}
      />
    )
  return (
    <Chat
      session={session}
      info={info}
      signOut={async () => {
        try {
          await request('logout', { token: session.credential, body: {} })
        } catch (error) {
          if (error.status !== 401) throw error
        }
        storage.removeItem(key)
        location.replace('/')
      }}
    />
  )
}

const root = createRoot(document.querySelector('#root'))
try {
  const info = await request('info')
  root.render(<App info={info} />)
} catch {
  root.render(
    <main className="opening" role="alert">
      Couldn’t reach the server. Check that it’s running and <a href="/">try again</a>.
    </main>,
  )
}
