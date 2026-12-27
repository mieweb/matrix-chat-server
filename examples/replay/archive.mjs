// Synthetic fixtures only. A host must supply each actor's authenticated test session.
import { isDeepStrictEqual } from 'node:util'
import { CONTEXT, RECONFIRM, projectTimeline } from '@mieweb/matrix-chat-server/revisions'

function check(condition) {
  if (!condition) throw new Error('Invalid or unsupported superchat/v1 conversation')
}
function label(value, limit) {
  check(
    typeof value === 'string' &&
      value.trim() &&
      value.length <= limit &&
      !/[\p{Cs}\p{Bidi_Control}]|<\/?[a-z][^>]*>/iu.test(value),
  )
  return value
}

// Validate before any session exchange or write. Rebuild the public shape
// field by field so extra input (including credentials) cannot be re-exported.
export function validateArchive(input) {
  const data = typeof input === 'string' ? JSON.parse(input) : input
  check(data?.schema === 'superchat/v1')
  const title = label(data.title, 100)
  check(
    Buffer.byteLength(title) <= 255 &&
      Array.isArray(data.participants) &&
      data.participants.length > 0 &&
      data.participants.length <= 8,
  )
  const actors = new Set()
  const participants = data.participants.map((person) => {
    const id = person?.id
    check(typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id) && !actors.has(id))
    actors.add(id)
    return { id, name: label(person.name, 64) }
  })
  check(Array.isArray(data.actions) && data.actions.length <= 100)
  const sent = new Map()
  const actions = data.actions.map((action, index) => {
    const actorId = action?.actorId
    const command = action?.command
    check(actors.has(actorId) && command)
    const { type, messageId, messageIds } = command
    if (type === 'reconfirm') {
      check(Array.isArray(messageIds) && messageIds.length > 0 && messageIds.length <= sent.size)
      for (const id of messageIds) {
        const reply = sent.get(id)
        check(reply?.actorId === actorId && reply.review)
        reply.review = false
      }
      return { actorId, command: { type, messageIds: [...messageIds] } }
    }
    const text = label(command.text, 2000)
    if (type === 'send') {
      sent.set(String(index + 1), { actorId, text, review: false })
      return { actorId, command: { type, text } }
    }
    const source = sent.get(messageId)
    check(type === 'edit' && source?.actorId === actorId && source.text !== text)
    source.text = text
    source.review = false
    for (const [id, row] of sent) if (+id > +messageId) row.review = true
    return { actorId, command: { type, messageId, text } }
  })
  // One bulk action must fit in one PUT. Use the same wire encoding as
  // replay. Each local ID is '$' plus 32 bytes encoded as unpadded base64url.
  const versions = new Map()
  const placeholder = '$' + Buffer.alloc(32).toString('base64url')
  for (const [index, { command }] of actions.entries()) {
    const [, content] = wire(command, versions)
    if (Buffer.byteLength(JSON.stringify(content)) > 64 * 1024)
      throw new Error('Expanded Matrix action ' + (index + 1) + ' exceeds 64 KiB')
    advance(versions, index + 1, command, placeholder)
  }
  return { schema: data.schema, title, participants, actions }
}

// A v1 chat is a single sequence. Each send answers the previous message
// and records the exact versions of all its ancestors in that sequence.
export function wire(command, versions) {
  const known = [...versions.values()]
  const context = (pair) => known.slice(0, known.indexOf(pair))
  if (command.type === 'reconfirm')
    return [
      RECONFIRM,
      {
        replies: command.messageIds.map((id) => {
          const pair = versions.get(id)
          return { ...pair, context: context(pair) }
        }),
      },
    ]
  const content = { msgtype: 'm.text', body: command.text }
  if (command.type === 'send') {
    const previous = known.at(-1)
    return [
      'm.room.message',
      {
        ...content,
        [CONTEXT]: known,
        ...(previous && { 'm.relates_to': { 'm.in_reply_to': { event_id: previous.event_id } } }),
      },
    ]
  }
  const target = versions.get(command.messageId)
  return [
    'm.room.message',
    {
      msgtype: 'm.text',
      body: '* ' + command.text,
      'm.new_content': { ...content, [CONTEXT]: context(target) },
      'm.relates_to': { rel_type: 'm.replace', event_id: target.event_id },
    },
  ]
}

export function advance(versions, actionNumber, command, event_id) {
  if (command.type === 'send')
    versions.set(String(actionNumber), { event_id, revision_id: event_id })
  if (command.type === 'edit') versions.get(command.messageId).revision_id = event_id
}

export async function replayArchive(chat, input, sessionFor = (id) => id) {
  const archive = validateArchive(input)
  const devices = new Map()
  for (const { id } of archive.participants)
    devices.set(id, await chat.exchange(await sessionFor(id)))
  const members = archive.participants.map((p) => ({ ...p, user_id: devices.get(p.id).user_id }))
  check(new Set(members.map((m) => m.user_id)).size === members.length)

  async function request(actorId, method, path, body) {
    const response = await chat.handle(
      new Request('https://replay.invalid/_matrix/client/v3/' + path, {
        method,
        body: JSON.stringify(body),
        headers: {
          authorization: 'Bearer ' + devices.get(actorId).access_token,
          'content-type': 'application/json',
        },
      }),
    )
    if (!response.ok) throw new Error('Matrix replay request failed (' + response.status + ')')
    return response.json()
  }
  const [creator, ...guests] = members
  const { room_id: roomId } = await request(creator.id, 'POST', 'createRoom', {
    name: archive.title,
    preset: 'private_chat',
    creation_content: { 'm.federate': false },
    invite: guests.map((m) => m.user_id),
    // The synthetic roster carries display names and actor aliases, never sessions.
    topic: JSON.stringify({ schema: archive.schema, members }),
  })
  const room = 'rooms/' + encodeURIComponent(roomId)
  for (const guest of guests) await request(guest.id, 'POST', room + '/join', {})

  const versions = new Map()
  for (const [index, { actorId, command }] of archive.actions.entries()) {
    const [type, content] = wire(command, versions)
    const { event_id } = await request(
      actorId,
      'PUT',
      room + '/send/' + type + '/' + (index + 1),
      content,
    )
    advance(versions, index + 1, command, event_id)
  }

  const events = []
  let cursor = '0'
  do {
    const page = await request(
      creator.id,
      'GET',
      room + '/messages?dir=f&limit=100&from=' + encodeURIComponent(cursor),
    )
    events.push(...page.chunk)
    cursor = page.end
  } while (cursor)
  return {
    roomId,
    events,
    messages: projectTimeline(roomId, events),
    archive: exportArchive(events),
  }
}

/** Export a full, forward-ordered replay room. Refuse to fill gaps or recover deleted text. */
export function exportArchive(events) {
  check(
    events.length &&
      events.every(
        (e) =>
          e.room_id === events[0].room_id &&
          !e.unsigned?.redacted_because &&
          e.type !== 'm.room.redaction',
      ),
  )
  const title = events.find((e) => e.type === 'm.room.name')?.content.name
  const { schema, members } = JSON.parse(
    events.find((e) => e.type === 'm.room.topic')?.content.topic ?? '{}',
  )
  check(Array.isArray(members))
  const actors = new Map(members.map((m) => [m.user_id, m.id]))
  check(actors.size === members.length)
  const ids = new Map()
  const versions = new Map()
  const actions = []
  for (const { type, event_id, sender, content, state_key } of events) {
    if (state_key !== undefined) continue
    const actorId = actors.get(sender)
    const relation = content['m.relates_to']
    let command
    if (type === RECONFIRM) {
      command = {
        type: 'reconfirm',
        messageIds: content.replies.map((item) => ids.get(item.event_id)),
      }
    } else {
      check(type === 'm.room.message')
      if (relation?.rel_type === 'm.replace') {
        command = {
          type: 'edit',
          messageId: ids.get(relation.event_id),
          text: content['m.new_content'].body,
        }
      } else {
        ids.set(event_id, String(actions.length + 1))
        command = { type: 'send', text: content.body }
      }
    }
    // v1 cannot represent missing evidence or an offline reply to an older
    // version. Reject a lossy conversion that could change apparent intent.
    check(isDeepStrictEqual(wire(command, versions), [type, content]))
    actions.push({ actorId, command })
    advance(versions, actions.length, command, event_id)
  }
  return validateArchive({ schema, title, participants: members, actions })
}
