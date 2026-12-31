import React, { useEffect, useRef, useState } from 'react'
import { Check, History, Pencil, Trash2, X } from 'lucide-react'
import { SuperChat } from '@panel'
import { canPreviewLink } from '@mieweb/matrix-chat-server/preview-link'
import { draftContext } from './client.mjs'

function plainText(text) {
  return text
}

function linkedText(text) {
  // Split on whitespace, never on a query, fragment, or length boundary.
  return text.split(/(\s+)/).map((token, index) =>
    canPreviewLink(token) ? (
      <a
        key={index}
        href={token}
        data-superchat-link=""
        target="_blank"
        rel="noopener noreferrer"
        className="underline"
      >
        {token}
      </a>
    ) : (
      token
    ),
  )
}

const label = {
  needs_review: 'Needs review',
  current: 'Current',
  context_unknown: 'Context unknown',
  reconfirmed: 'Reconfirmed',
}
const pending = (row) => ['needs_review', 'context_unknown'].includes(row.metadata.review)
const date = (value) =>
  new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  })
function Edit({ message, save, close, busy }) {
  const dialog = useRef(null)
  const context = useRef(
    message.metadata.review === 'context_unknown'
      ? message.metadata.context
      : message.metadata.reviewedContext,
  )
  useEffect(() => {
    dialog.current.showModal()
  }, [])
  return (
    <dialog ref={dialog} className="demo-edit" onClose={close} aria-label="Edit message">
      <form
        onSubmit={(event) => {
          event.preventDefault()
          const text = event.currentTarget.elements.text.value.trim()
          if (text && text !== message.text) save(text, context.current)
        }}
      >
        <h2>Edit message</h2>
        <textarea name="text" aria-label="Edit message" required defaultValue={message.text} />
        <div className="d-actions">
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button className="d-primary" disabled={busy}>
            Save edit
          </button>
        </div>
      </form>
    </dialog>
  )
}

function HistoryPanel({ messages, selected, reset, name }) {
  const item =
    messages.find((m) => m.id === selected) ?? messages.find((m) => m.editedAt) ?? messages[0]
  if (!item) return null
  const versions = [...item.revisions, item]
  const replies = new Map()
  for (const row of messages) {
    if (!row.metadata.reviewedContext.some((ref) => ref.event_id === item.id)) continue
    const { review } = row.metadata
    const key = row.participantId + '/' + review
    const count = 1 + (replies.get(key)?.count ?? 0)
    replies.set(key, { author: name(row.participantId), review, count })
  }
  return (
    <aside className="d-side" aria-label="Revision history">
      <h2>
        <History size={18} /> Revision history
      </h2>
      <p className="d-author">
        {name(item.participantId)} ·{' '}
        {versions.length === 1 ? '1 version' : versions.length + ' versions'}
      </p>
      <ol className="d-versions">
        {versions.map((v, i) => (
          <li key={v.revisionId ?? item.metadata.revisionId}>
            <strong>
              {i === 0
                ? 'Original'
                : i === versions.length - 1
                  ? 'Current version'
                  : 'Previous version'}
            </strong>
            <p dir="auto">{v.text}</p>
            <time dateTime={v.editedAt ?? v.time}>{date(v.editedAt ?? v.time)}</time>
          </li>
        ))}
      </ol>
      {replies.size > 0 && (
        <>
          <h3>Reply status</h3>
          <ul className="d-replies">
            {[...replies].map(([id, { author, review, count }]) => (
              <li key={id}>
                <span>
                  {author}
                  {count > 1 ? ' · ' + count + ' replies' : ''}
                </span>
                <span className={'d-state ' + review}>{label[review]}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="d-note">
        Needs review means the reply refers to an earlier version. Context unknown means the
        original wording can’t be verified.
      </p>
      <button className="d-close" onClick={reset} aria-label="Close history">
        <X size={18} />
      </button>
    </aside>
  )
}

export function Conversation({
  room,
  people,
  connect,
  readOnly = false,
  onConflict,
  onDraftChange,
  onSendingChange,
  tools,
  notice,
  connectedLabel,
  compact = false,
  empty,
  placeholder = 'Write a reply…',
}) {
  const [client, setClient] = useState(null)
  const [messages, setMessages] = useState([])
  const [selected, select] = useState(null)
  const [editing, edit] = useState(null)
  const [status, setStatus] = useState('Connecting')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const draft = useRef(null)
  const sending = useRef(null)
  const name = (id) => people.find((p) => p.id === id)?.name ?? id

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    connect(signal)
      .then((api) => {
        if (signal.aborted) return
        return api.watch((rows) => {
          if (signal.aborted) return
          if (!rows) {
            draft.current = sending.current = null
            edit(null)
            select(null)
          }
          setClient(rows ? api : null)
          setMessages(rows ?? [])
        }, setStatus)
      })
      .catch(() => {
        if (!signal.aborted) {
          draft.current = sending.current = null
          setClient(null)
          setMessages([])
          setStatus('Room unavailable')
        }
      })
    return () => controller.abort()
  }, [connect])

  async function act(operation) {
    if (busy || readOnly) return false
    setBusy(true)
    setError('')
    try {
      await operation()
      return true
    } catch (e) {
      if (e.status === 409) onConflict?.()
      setError(
        e.status === 409
          ? 'The conversation changed. Review the latest wording.'
          : e.status === 413
            ? 'The update exceeds 64 KiB. Shorten the message or confirm fewer replies.'
            : 'Could not save. Check your connection and try again.',
      )
      return false
    } finally {
      setBusy(false)
    }
  }
  const canConfirm = (row) =>
    row.participantId === client?.userId && pending(row) && row.metadata.reviewedContext.length > 0
  const mine = messages.filter(canConfirm)
  const confirmRows = (rows) =>
    act(() =>
      client.reconfirm(
        messages,
        rows.map((row) => row.id),
      ),
    )
  const editor = messages.find((m) => m.metadata.revisionId === editing)
  // The panel's built-in fallback compares timestamps. Let Matrix's explicit
  // event references control history and review through the footer extension.
  const thread = messages.map(({ id, text, time, participantId, linkPreviewMode }) => ({
    id,
    text,
    time,
    participantId,
    linkPreviewMode,
  }))
  function footer({ id }, { isSelf }) {
    const row = messages.find((m) => m.id === id)
    if (!row) return null
    const { review, revisionId } = row.metadata
    return (
      <div className={'d-row ' + (isSelf ? 'own' : '')} title={date(row.time)}>
        {row.editedAt && (
          <button className="d-link" onClick={() => select(id)}>
            <History size={13} /> Edited
            <span className="d-versions-label"> · {row.revisions.length + 1} versions</span>
          </button>
        )}
        {review !== 'current' && (
          <span
            className={'d-state ' + review}
            title={row.reconfirmation && date(row.reconfirmation.time)}
          >
            {review === 'reconfirmed' && <Check size={13} />} {label[review]}
          </span>
        )}
        {canConfirm(row) && (
          <button className="d-link" disabled={busy || readOnly} onClick={() => confirmRows([row])}>
            Reconfirm
          </button>
        )}
        {isSelf && (
          <>
            <button
              aria-label="Edit message"
              title="Edit message"
              disabled={busy || readOnly}
              onClick={() => edit(revisionId)}
            >
              <Pencil size={14} />
            </button>
            <button
              aria-label="Redact message"
              title="Redact message"
              disabled={busy || readOnly}
              onClick={() => {
                if (window.confirm('Remove this message and its visible history?'))
                  act(() => client.redact(row.id))
              }}
            >
              <Trash2 size={14} />
            </button>
          </>
        )}
      </div>
    )
  }

  return (
    <>
      <div className="d-toolbar">
        <h1>{room.title}</h1>
        <span className="d-connection" role="status">
          <i className={status === 'Connected' ? 'online' : ''} />
          {status === 'Connected' && connectedLabel ? connectedLabel : status}
        </span>
        {mine.length > 1 && (
          <button
            className="d-primary"
            disabled={busy || readOnly}
            onClick={() => confirmRows(mine)}
          >
            Reconfirm all ({mine.length})
          </button>
        )}
        {client && tools?.(messages)}
        <button
          className="d-mobile"
          disabled={!messages.length}
          onClick={() => select(messages.find((m) => m.editedAt)?.id ?? messages[0]?.id)}
          aria-label="Show history"
        >
          <History size={18} />
        </button>
      </div>
      {notice}
      {error && !readOnly && (
        <div className="d-error" role="alert">
          {error}
        </div>
      )}
      <div className={'d-workspace ' + (selected ? 'show-history' : '')}>
        <div className="d-chat">
          {client && !messages.length && empty}
          {client && (
            <SuperChat
              virtualized={compact}
              conversation={{ id: room.id, title: room.title, participants: people, thread }}
              currentParticipantId={client.userId}
              readOnly={readOnly}
              showHeader={false}
              allowAttachments={false}
              renderTextContent={client.resolveLinkPreview ? linkedText : plainText}
              resolveLinkPreview={client.resolveLinkPreview}
              renderMessageFooter={footer}
              placeholder={placeholder}
              onDraftChange={(text) => {
                draft.current = text ? (draft.current ?? draftContext(messages)) : null
                onDraftChange?.(text)
              }}
              composerProps={{
                onEdit: () => {
                  draft.current ??= draftContext(messages)
                },
                onSendRequested: () => {
                  sending.current = draft.current ?? draftContext(messages)
                },
              }}
              onMessageSent={async (text, { linkPreviewMode }) => {
                const context = sending.current ?? draft.current ?? draftContext(messages)
                onSendingChange?.(true)
                try {
                  if (!(await act(() => client.send(text, context, linkPreviewMode)))) {
                    draft.current ??= context
                    throw new Error('Message not sent')
                  }
                } finally {
                  onSendingChange?.(false)
                }
              }}
            />
          )}
        </div>
        {(!compact || selected) && (
          <HistoryPanel
            messages={messages}
            selected={selected}
            name={name}
            reset={() => select(null)}
          />
        )}
        {editor && (
          <Edit
            key={editing}
            message={editor}
            close={() => edit(null)}
            busy={busy || readOnly}
            save={async (text, context) => {
              if (await act(() => client.edit(editor.id, text, context, editor.linkPreviewMode)))
                edit(null)
            }}
          />
        )}
      </div>
    </>
  )
}
