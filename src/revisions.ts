import { isMediaMessageType, parseMxc, type MediaMessageType } from './mxc.js'
import type { Content, RoomEvent } from './model.js'

export const CONTEXT = 'org.mieweb.superchat.context'
export const RECONFIRM = 'org.mieweb.superchat.reconfirm'
export const LINK_PREVIEW = 'org.mieweb.superchat.link_preview'

// A missing preference uses the reader's legacy text behavior. An unknown
// preference must never opt its author into a network request.
export function linkPreviewMode(value: unknown) {
  if (value === undefined || value === 'image' || value === 'text') return value
  return 'url'
}

export type RevisionRef = { event_id: string; revision_id: string }
export type PanelMessage = {
  id: string
  participantId: string
  text: string
  linkPreviewMode?: ReturnType<typeof linkPreviewMode>
  time: string
  editedAt?: string
  revisions: { revisionId: string; time: string; text: string }[]
  reconfirmation?: {
    time: string
    replyVersion: string
    edits: { messageId: string; editedAt: string }[]
  }
  metadata: {
    revisionId: string
    media?: { msgtype: MediaMessageType; url: string; info?: Content }
    threadId: string
    replyTo?: string
    review: 'current' | 'context_unknown' | 'needs_review' | 'reconfirmed'
    context: RevisionRef[]
    reviewedContext: RevisionRef[]
    reconfirmationId?: string
  }
}

const record = (value: unknown): value is Content =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const time = (event: RoomEvent) => new Date(event.origin_server_ts).toISOString()
const ref = (row: PanelMessage): RevisionRef => ({
  event_id: row.id,
  revision_id: row.metadata.revisionId,
})
const relation = (event: RoomEvent) => {
  const rel = event.content['m.relates_to']
  return record(rel) ? rel : {}
}

function references(value: unknown): RevisionRef[] | undefined {
  if (!Array.isArray(value)) return
  const result: RevisionRef[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!record(item) || !id(item.event_id) || !id(item.revision_id) || seen.has(item.event_id))
      return
    seen.add(item.event_id)
    result.push({ event_id: item.event_id, revision_id: item.revision_id })
  }
  return result
}

/** Freeze this list when composition starts, including for an offline draft. */
export function contextFor(messages: readonly PanelMessage[], replyTo: string): RevisionRef[] {
  const parent = messages.find((row) => row.id === replyTo)
  if (!parent || (parent.metadata.replyTo && !parent.metadata.reviewedContext.length))
    throw new Error('Reply target or its context is unavailable')
  return [...parent.metadata.reviewedContext.map((pair) => ({ ...pair })), ref(parent)]
}

/** Build one event from the exact panel snapshot reviewed by the author. */
export function reconfirmationFor(messages: readonly PanelMessage[], replyIds: readonly string[]) {
  const byId = new Map(messages.map((row) => [row.id, row]))
  if (!replyIds.length || new Set(replyIds).size !== replyIds.length)
    throw new Error('Select distinct replies')
  return {
    replies: replyIds.map((replyId) => {
      const reply = byId.get(replyId)
      if (!reply?.metadata.reviewedContext.length || reply.metadata.review === 'current')
        throw new Error('Reply has no context to review')
      return { ...ref(reply), context: reply.metadata.reviewedContext.map((pair) => ({ ...pair })) }
    }),
  }
}

function matches(
  reply: PanelMessage | undefined,
  sender: string,
  item: unknown,
): reply is PanelMessage {
  if (
    !reply ||
    reply.participantId !== sender ||
    !record(item) ||
    reply.metadata.revisionId !== item.revision_id ||
    reply.metadata.review === 'current'
  )
    return false
  const context = references(item.context)
  const expected = reply.metadata.reviewedContext
  return (
    !!context?.length &&
    context.length === expected.length &&
    context.every(
      (pair, i) =>
        pair.event_id === expected[i]?.event_id && pair.revision_id === expected[i]?.revision_id,
    )
  )
}

/** Reject an entire incoming request if any item is stale, foreign or malformed. */
export function validReconfirmation(
  roomId: string,
  events: readonly RoomEvent[],
  sender: string,
  content: Content,
): boolean {
  const items = content.replies
  if (!Array.isArray(items) || !items.length) return false
  const messages = new Map(projectTimeline(roomId, events).map((row) => [row.id, row]))
  const seen = new Set<string>()
  for (const item of items) {
    if (
      !record(item) ||
      !id(item.event_id) ||
      seen.has(item.event_id) ||
      !matches(messages.get(item.event_id), sender, item)
    )
      return false
    seen.add(item.event_id)
  }
  return true
}

/** Input must already be authorized for this reader. No persistent text cache. */
export function projectTimeline(roomId: string, events: readonly RoomEvent[]): PanelMessage[] {
  const room = events.filter((event) => event.room_id === roomId && !('state_key' in event))
  const removed = new Set<string>()
  for (const event of room) {
    if (event.unsigned?.redacted_because) removed.add(event.event_id)
    if (event.type === 'm.room.redaction' && id(event.content.redacts))
      removed.add(event.content.redacts)
  }
  const timeline = [...new Map(room.map((event) => [event.event_id, event])).values()].sort(
    (a, b) =>
      a.origin_server_ts - b.origin_server_ts ||
      (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0),
  )

  const originals = new Map<string, RoomEvent | undefined>()
  const edits = new Map<string, RoomEvent[]>()
  for (const event of timeline) {
    if (event.type !== 'm.room.message') continue
    // Preserve only a gap in the sequence. Once a message is scrubbed we
    // cannot tell whether it started a topic or replied to a previous one.
    if (removed.has(event.event_id)) {
      originals.set(event.event_id, undefined)
      continue
    }
    const rel = relation(event)
    if (rel.rel_type === 'm.replace') {
      const next = event.content['m.new_content']
      if (id(rel.event_id) && record(next) && typeof next.body === 'string' && id(next.msgtype)) {
        const group = edits.get(rel.event_id) ?? []
        group.push({ ...event, content: next })
        edits.set(rel.event_id, group)
      }
    } else if (typeof event.content.body === 'string' && id(event.content.msgtype)) {
      originals.set(event.event_id, event)
    }
  }

  const rows = new Map<string, PanelMessage>()
  let mainRoot: string | undefined
  for (const [eventId, original] of originals) {
    if (!original) {
      mainRoot = eventId
      continue
    }
    const versions = [
      original,
      ...(edits.get(eventId) ?? []).filter((edit) => edit.sender === original.sender),
    ]
    const latest = versions.at(-1)!
    const { msgtype, url, info } = latest.content
    // An editor that doesn't know this extension may omit it from m.new_content.
    const preference = versions.findLast((v) => LINK_PREVIEW in v.content)

    const rel = relation(original)
    const rich = rel['m.in_reply_to']
    const thread = rel.rel_type === 'm.thread' && id(rel.event_id) ? rel.event_id : undefined
    const declared = references(original.content[CONTEXT])
    // An m.thread fallback points to a transport predecessor, not the premise.
    const direct =
      record(rich) && id(rich.event_id) && !(thread && rel.is_falling_back === true)
        ? rich.event_id
        : undefined
    let replyTo = direct ?? thread ?? declared?.at(-1)?.event_id
    if (!replyTo && !declared) replyTo = mainRoot
    if (!replyTo) mainRoot = eventId
    rows.set(eventId, {
      id: eventId,
      participantId: original.sender,
      time: time(original),
      text: latest.content.body as string,
      ...(preference && { linkPreviewMode: linkPreviewMode(preference.content[LINK_PREVIEW]) }),
      ...(latest !== original && { editedAt: time(latest) }),
      revisions: versions.slice(0, -1).map((version) => ({
        revisionId: version.event_id,
        time: time(version),
        text: version.content.body as string,
      })),
      metadata: {
        revisionId: latest.event_id,
        ...(isMediaMessageType(msgtype) &&
          typeof url === 'string' &&
          parseMxc(url) && {
            media: { msgtype, url, ...(record(info) && { info }) },
          }),
        threadId: thread ?? replyTo ?? eventId,
        ...(replyTo && { replyTo }),
        context: references(latest.content[CONTEXT]) ?? [],
        reviewedContext: [],
        review: replyTo ? 'context_unknown' : 'current',
      },
    })
  }

  // Derive scope from original relationships, then compare evidence by event
  // identity. Dates, read receipts and proximity cannot establish what was seen.
  for (const row of rows.values()) {
    const meta = row.metadata
    if (!meta.replyTo) continue
    const rel = relation(originals.get(row.id)!)
    const chain: PanelMessage[] = []
    const seen = new Set([row.id])
    let target: string | undefined = meta.replyTo
    while (target && !seen.has(target)) {
      const parent = rows.get(target)
      if (!parent) break
      chain.push(parent)
      seen.add(parent.id)
      // A thread starts at its named root without changing the root's own
      // earlier context or pulling that context into the new thread.
      target =
        rel.rel_type === 'm.thread' && rel.event_id === parent.id
          ? undefined
          : parent.metadata.replyTo
    }
    const root = chain.at(-1)
    if (!root || target) continue
    if (rel.rel_type === 'm.thread' && rel.event_id !== root.id) continue
    meta.threadId = root.id
    chain.reverse()
    meta.reviewedContext = chain.map(ref)
    if (
      meta.context.length !== chain.length ||
      !chain.every((source, i) => {
        const pair = meta.context[i]
        return (
          pair?.event_id === source.id &&
          (pair.revision_id === source.metadata.revisionId ||
            source.revisions.some((version) => version.revisionId === pair.revision_id))
        )
      })
    )
      continue
    meta.review = meta.context.some(
      (pair, i) => pair.revision_id !== meta.reviewedContext[i]?.revision_id,
    )
      ? 'needs_review'
      : 'current'
  }

  // Revalidate each item independently on replay. Editing one reply in a
  // previously valid batch must not withdraw the other authors' evidence.
  for (const event of timeline) {
    if (
      event.type !== RECONFIRM ||
      removed.has(event.event_id) ||
      !Array.isArray(event.content.replies)
    )
      continue
    for (const item of event.content.replies) {
      if (!record(item) || !id(item.event_id)) continue
      const row = rows.get(item.event_id)
      if (!matches(row, event.sender, item)) continue
      row.metadata.review = 'reconfirmed'
      row.metadata.reconfirmationId = event.event_id
      row.reconfirmation = {
        time: time(event),
        replyVersion: row.editedAt ?? row.time,
        edits: row.metadata.reviewedContext.map((pair) => {
          const source = rows.get(pair.event_id)!
          return { messageId: source.id, editedAt: source.editedAt ?? source.time }
        }),
      }
    }
  }
  return [...rows.values()]
}

/** Private delivery targets for one newly accepted edit, deduplicated by MXID. */
export function affectedAuthors(
  roomId: string,
  events: readonly RoomEvent[],
  editId: string,
): string[] {
  const rows = projectTimeline(roomId, events)
  const editor = rows.find((row) => row.metadata.revisionId === editId && row.editedAt)
  if (!editor) return []
  return [
    ...new Set(
      rows
        .filter(
          (row) =>
            row.participantId !== editor.participantId &&
            (row.metadata.review === 'needs_review' || row.metadata.review === 'context_unknown') &&
            row.metadata.reviewedContext.some((pair) => pair.revision_id === editId),
        )
        .map((row) => row.participantId),
    ),
  ]
}
