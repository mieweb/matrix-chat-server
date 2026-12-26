import React, { useEffect, useRef, useState } from 'react'
import { ChevronDown, Users } from 'lucide-react'
import { membershipRequest } from './client.mjs'

const captions = {
  empty:
    'Alex can create a separate test room on Fastify. Jordan will join from Hono as an observer.',
  created: 'Alex created the room on Fastify. Jordan joined from Hono.',
  invited: 'Alex invited Sam on Meteor. Sam can now accept the invitation.',
  joined: 'Sam joined from Meteor and can read the room.',
  left: 'Sam left the room from Meteor. Alex can invite Sam again.',
  resolved: 'Sam left on Meteor while Alex removed Sam on Fastify. ',
  removed: 'Alex removed Sam. Meteor confirmed that Sam can no longer read the room.',
}

const actions = {
  create: 'Create test room',
  invite: 'Invite Sam',
  join: 'Join as Sam',
  leave: 'Leave as Sam',
  kick: 'Remove Sam',
  conflict: 'Run leave and removal together',
}

function controls(stage) {
  if (stage === 'empty') return ['create']
  if (stage === 'invited') return ['join']
  if (stage === 'joined') return ['leave', 'kick', 'conflict']
  return ['invite']
}

const outcomes = { kick: 'Alex’s removal', leave: 'Sam’s departure' }

function status(result) {
  if (!result) return 'Checking membership…'
  if (result.stage !== 'resolved') return captions[result.stage]
  return (
    captions.resolved +
    `Fastify and Hono agreed on ${outcomes[result.outcome]}. Meteor denied Sam access.`
  )
}

function Roster({ space, roomId }) {
  const [result, setResult] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const action = useRef(null)
  useEffect(() => {
    let request, timer
    // Poll only while visible. A stale status must never replace the result
    // of a later action. Only reads are repeated after a failed request.
    async function run(command = 'status') {
      clearTimeout(timer)
      request?.abort()
      const controller = new AbortController()
      request = controller
      if (command !== 'status') setBusy(true)
      try {
        const next = await membershipRequest(space, roomId, command, controller.signal)
        if (controller.signal.aborted) return
        if (!Object.hasOwn(captions, next.stage)) throw Error('Unknown membership state')
        if (next.stage === 'resolved' && !Object.hasOwn(outcomes, next.outcome))
          throw Error('Unknown conflict outcome')
        setResult(next)
        setError('')
      } catch {
        if (controller.signal.aborted) return
        setResult(null)
        setError('Could not verify room membership. Checking again…')
      } finally {
        if (!controller.signal.aborted) {
          setBusy(false)
          timer = setTimeout(run, 4000)
        }
      }
    }
    action.current = run
    run()
    return () => {
      clearTimeout(timer)
      request?.abort()
    }
  }, [space, roomId])

  const stage = result?.stage
  return (
    <>
      {stage && stage !== 'empty' && (
        <ul className="d-roster" aria-label="Test room participants">
          <li>
            <strong>Alex · Fastify</strong>Owner
          </li>
          <li>
            <strong>Jordan · Hono</strong>Observer
          </li>
          <li>
            <strong>Sam · Meteor</strong>
            {stage === 'created'
              ? 'Not invited'
              : stage === 'joined'
                ? 'Member'
                : stage === 'invited'
                  ? 'Invited'
                  : 'No access'}
          </li>
        </ul>
      )}
      {error ? (
        <p role="alert" className="d-error">
          {error}
        </p>
      ) : (
        <p role="status">{busy ? 'Updating membership…' : status(result)}</p>
      )}
      {stage && (
        <div className="d-controls">
          {controls(stage).map((command) => (
            <button key={command} disabled={busy} onClick={() => action.current(command)}>
              {actions[command]}
            </button>
          ))}
        </div>
      )}
      {result?.roomId && (
        <p>
          Test room <bdi>{result.roomId}</bdi>
        </p>
      )}
    </>
  )
}

export function Membership({ space, roomId, mode }) {
  const [open, setOpen] = useState(false)
  return (
    <section className="d-membership">
      <button
        className="d-network-toggle"
        aria-expanded={open}
        aria-controls="membership"
        onClick={() => setOpen(!open)}
      >
        <Users size={16} /> Room membership <ChevronDown size={16} />
      </button>
      <div id="membership" hidden={!open}>
        <p>
          Everyone in this workspace can play each role. This exercise leaves the sample chat
          unchanged.
        </p>
        {open &&
          (mode === 'connected' ? (
            <Roster space={space} roomId={roomId} />
          ) : (
            <p role="status">
              {mode ? 'Restore the network before changing membership.' : 'Checking network…'}
            </p>
          ))}
      </div>
    </section>
  )
}
