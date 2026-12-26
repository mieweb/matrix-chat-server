import { localActor } from '../superchat/fixtures.mjs'
import { isDeepStrictEqual } from 'node:util'
import {
  CONTEXT,
  RECONFIRM,
  projectTimeline,
  validReconfirmation,
} from '@mieweb/matrix-chat-server/revisions'
import { validateArchive } from '../replay/archive.mjs'

const unsupported =
  'This conversation cannot be exported without changing its reply history. Try a conversation with complete, unredacted context.'

/** Export only the selected authorized room. Its live roster includes late joins. */
export function workspaceArchive(state, roomId, people) {
  try {
    const room = JSON.parse(state.data).rooms.find((r) => r.id === roomId)
    return archiveEvents(room, people)
  } catch {
    throw new Error(unsupported)
  }
}

// A remote homeserver's forward timeline can begin at its own join. The
// invite-only room's trusted fixture state contains the complete roster.
export function archiveEvents({ id: roomId, events, creator, title }, people) {
  try {
    const server = creator?.slice(creator.indexOf(':'))
    const actors = new Map(
      people.map((person) => [person.mxid ?? '@' + localActor(person.id) + server, person.id]),
    )
    const joined = new Set(creator ? [] : actors.keys())
    const messages = events.filter((e) => e.state_key === undefined)
    if (
      messages.length > 100 ||
      events.some(
        (e) =>
          e.room_id !== roomId || e.unsigned?.redacted_because || e.type === 'm.room.redaction',
      )
    )
      throw new Error()
    const rows = new Map(projectTimeline(roomId, messages).map((row) => [row.id, row]))
    const sent = new Map()
    const actions = []
    for (const event of events) {
      const { event_id, sender, type, content, state_key } = event
      if (state_key !== undefined) {
        if (type === 'm.room.member') {
          if (content.membership === 'join') joined.add(state_key)
          else joined.delete(state_key)
        }
        continue
      }
      const actorId = actors.get(sender)
      if (!actorId || !joined.has(sender)) throw new Error()
      if (type === RECONFIRM) {
        if (!validReconfirmation(roomId, messages.slice(0, actions.length), sender, content))
          throw new Error()
        const messageIds = content.replies.map((reply) => sent.get(reply.event_id).id)
        actions.push({ actorId, command: { type: 'reconfirm', messageIds } })
        continue
      }
      const relation = content['m.relates_to']
      const edit = relation?.rel_type === 'm.replace'
      const original = edit ? relation.event_id : event_id
      const body = edit ? content['m.new_content'] : content
      const row = rows.get(original)
      if (
        type !== 'm.room.message' ||
        body.msgtype !== 'm.text' ||
        row?.participantId !== sender ||
        (!edit && relation?.rel_type)
      )
        throw new Error()

      // A replay links the full sequence. The panel also permits replies
      // directly to the opening question. Omitting intervening answers is
      // safe only when no omitted answer was ever edited.
      const ancestors = row.metadata.reviewedContext.map((pair) => pair.event_id)
      if (row.metadata.replyTo && !ancestors.length) throw new Error()
      const earlier = [...sent.keys()].slice(0, edit ? sent.get(original).position : sent.size)
      const rootOnly =
        ancestors.length === 1 &&
        ancestors[0] === earlier[0] &&
        earlier.slice(1).every((id) => !rows.get(id).editedAt)
      if (!rootOnly && !isDeepStrictEqual(ancestors, earlier)) throw new Error()
      const expected = ancestors.map((id) => ({ event_id: id, revision_id: sent.get(id).revision }))
      if (!isDeepStrictEqual(body[CONTEXT], expected)) throw new Error()

      if (edit) {
        const target = sent.get(original)
        target.revision = event_id
        actions.push({ actorId, command: { type: 'edit', messageId: target.id, text: body.body } })
      } else {
        sent.set(event_id, {
          position: sent.size,
          id: String(actions.length + 1),
          revision: event_id,
        })
        actions.push({ actorId, command: { type: 'send', text: body.body } })
      }
    }
    title ??= events.find((e) => e.type === 'm.room.name')?.content.name
    return validateArchive({ schema: 'superchat/v1', title, participants: people, actions })
  } catch {
    // Never include a parser error, event payload or unrelated workspace data.
    throw new Error(unsupported)
  }
}
