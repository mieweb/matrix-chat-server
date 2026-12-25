import {
  CONTEXT,
  RECONFIRM,
  contextFor,
  projectTimeline,
  reconfirmationFor,
} from '@mieweb/matrix-chat-server/revisions'

export function draftContext(messages) {
  const root = messages.find((m) => !m.metadata.replyTo)
  return root ? contextFor(messages, root.id) : []
}

export async function connect(roomId, actor, signal) {
  const login = await fetch('/demo/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ actor }),
    signal,
  })
  if (!login.ok) throw new Error('Role unavailable')
  const { access_token, user_id } = await login.json()
  const room = 'rooms/' + encodeURIComponent(roomId)
  async function api(method, path, content) {
    const response = await fetch('/_matrix/client/v3/' + path, {
      method,
      signal,
      headers: { authorization: 'Bearer ' + access_token, 'content-type': 'application/json' },
      body: JSON.stringify(content),
    })
    if (!response.ok)
      throw Object.assign(new Error('Matrix request failed'), { status: response.status })
    return response.json()
  }
  const send = (type, content) =>
    api('PUT', room + '/send/' + type + '/' + crypto.randomUUID(), content)

  // Re-read authorized pages on changes and sync gaps. A redacted or inaccessible
  // body must never reappear from an incremental, browser-side event cache.
  async function history() {
    const events = []
    let from = '0'
    do {
      const page = await api(
        'GET',
        room + '/messages?dir=f&limit=100&from=' + encodeURIComponent(from),
      )
      events.push(...page.chunk)
      from = page.end
    } while (from)
    return projectTimeline(roomId, events)
  }

  return {
    userId: user_id,
    async watch(update, status) {
      let cursor
      while (!signal.aborted) {
        try {
          const path = cursor ? 'sync?timeout=10000&since=' + encodeURIComponent(cursor) : 'sync'
          const result = await api('GET', path)
          const reset = result['org.mieweb.superchat.reset'] === true
          const page = result.rooms.join[roomId]?.timeline
          if (
            reset ||
            result.rooms.leave[roomId] ||
            page?.limited ||
            page?.events.some((e) => e.type === 'm.room.redaction')
          )
            update(null)
          if (result.rooms.leave[roomId] || ((!cursor || reset) && !page))
            throw new Error('Room unavailable')
          // A long poll can time out or change only a different room.
          if (!page) {
            cursor = result.next_batch
            status('Connected')
            continue
          }
          const messages = await history()
          if (signal.aborted) return
          update(messages)
          cursor = result.next_batch
          status('Connected')
        } catch (error) {
          if (signal.aborted) return
          if (!(error instanceof TypeError)) throw error
          status('Reconnecting')
          await new Promise((resolve) => setTimeout(resolve, 1000))
        }
      }
    },
    send(text, context) {
      const parent = context.at(-1)
      return send('m.room.message', {
        msgtype: 'm.text',
        body: text,
        [CONTEXT]: context,
        ...(parent && { 'm.relates_to': { 'm.in_reply_to': { event_id: parent.event_id } } }),
      })
    },
    edit(id, text, context) {
      return send('m.room.message', {
        msgtype: 'm.text',
        body: '* ' + text,
        'm.relates_to': { rel_type: 'm.replace', event_id: id },
        'm.new_content': { msgtype: 'm.text', body: text, [CONTEXT]: context },
      })
    },
    reconfirm(messages, ids) {
      return send(RECONFIRM, reconfirmationFor(messages, ids))
    },
    redact(id) {
      return api('PUT', room + '/redact/' + encodeURIComponent(id) + '/' + crypto.randomUUID(), {})
    },
  }
}
