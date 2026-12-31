import { canPreviewLink } from '@mieweb/matrix-chat-server/preview-link'
import {
  CONTEXT,
  LINK_PREVIEW,
  RECONFIRM,
  contextFor,
  linkPreviewMode,
  projectTimeline,
  reconfirmationFor,
} from '@mieweb/matrix-chat-server/revisions'

export function draftContext(messages) {
  const root = messages.find((m) => !m.metadata.replyTo)
  return root ? contextFor(messages, root.id) : []
}

export const labPath = (transport) =>
  transport === 'bridge' ? '/matrix/?transport=bridge' : '/matrix/'

// A shared workspace selects its own transport. Only new workspaces can opt
// into the private test bridge. Never retry a failed Matrix request on it.
const newWorkspace = (transport) => (transport === 'bridge' ? { transport } : {})

// A proxy may time out while three homeservers prepare a workspace. Submit
// the original request only once. A pending capability stays in the POST body.
async function labRequest(action, body, { prepare = false, signal } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (prepare) {
    headers.prefer = 'respond-async'
    const deadline = AbortSignal.timeout(5 * 60 * 1000)
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline
  }
  for (;;) {
    const response = await fetch('/matrix/api/' + action, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      headers,
      body,
      signal,
    })
    if (response.status !== 202) return response
    if (!prepare) throw new Error('Unexpected pending request')
    const { pending } = await response.json()
    if (typeof pending !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(pending))
      throw new Error('Could not check room preparation.')
    body = JSON.stringify({ pending })
    await new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const cancel = () => {
        clearTimeout(timer)
        reject(signal.reason)
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancel)
        resolve()
      }, 2000)
      signal.addEventListener('abort', cancel, { once: true })
    })
  }
}

export async function networkRequest(space, roomId, mode, localOnly, signal) {
  const data = { space, roomId }
  if (mode === 'repair') data.repair = true
  else if (mode) data.mode = mode
  else if (localOnly) data.localOnly = true
  return controlRequest(data, signal)
}

export function membershipRequest(space, roomId, membership, signal) {
  return controlRequest({ space, roomId, membership }, signal)
}

async function controlRequest(data, signal) {
  const result = await labRequest('network', JSON.stringify(data), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(data.membership ? 35000 : 20000)]),
  })
  if (!result.ok) throw new Error('Network simulation unavailable')
  return result.json()
}

export async function openLab(requestedTransport) {
  if (!/^\/matrix\/?$/.test(location.pathname)) return (await fetch('/demo')).json()
  const link = /^#([a-f0-9]{32})\/([^/]+)$/.exec(location.hash)
  if (location.hash && !link) throw new Error('Invalid room link')
  const response = await labRequest(
    'open',
    JSON.stringify(link ? { space: link[1] } : newWorkspace(requestedTransport)),
    { prepare: !link && requestedTransport === 'matrix' },
  )
  if (link && [404, 410].includes(response.status))
    throw new Error('Room unavailable', { cause: 'missing-invitation' })
  if (!response.ok) throw new Error('Workspace unavailable')
  const data = await response.json()
  if (
    !/^[a-f0-9]{32}$/.test(data.space) ||
    (link && (link[1] !== data.space || !data.rooms.some((room) => room.id === link[2])))
  )
    throw new Error('Unknown room', { cause: 'missing-invitation' })
  return data
}

export async function connect(roomId, actor, signal, space) {
  const login = await fetch(space ? '/matrix/api/session' : '/demo/session', {
    credentials: 'omit',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ actor, space, roomId }),
    signal,
  })
  if (!login.ok) throw new Error('Role unavailable')
  return createClient(roomId, await login.json(), signal, { space })
}

function messageContent(body, context, mode) {
  return { msgtype: 'm.text', body, [CONTEXT]: context, [LINK_PREVIEW]: linkPreviewMode(mode) }
}

// Only the local authenticated thumbnail endpoint may supply bytes to SuperChat.
// Check the stream as well as its headers so chunked responses have the same cap.
async function readThumbnail(response) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  const limit = 256 * 1024
  if (
    !['image/jpeg', 'image/png', 'image/webp'].includes(type) ||
    Number(response.headers.get('content-length')) > limit
  ) {
    await response.body?.cancel()
    return
  }
  if (!response.body) return
  const reader = response.body.getReader()
  const bytes = new Uint8Array(limit)
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (size + value.byteLength > limit) {
      await reader.cancel()
      return
    }
    bytes.set(value, size)
    size += value.byteLength
  }
  if (size) return new Blob([bytes.subarray(0, size)], { type })
}

// The caller authenticates the participant. Only send the Matrix device token to Matrix.
export function createClient(
  roomId,
  session,
  signal,
  { space, refreshMembers, linkPreviews } = {},
) {
  const room = 'rooms/' + encodeURIComponent(roomId)
  async function request(method, path, content, requestSignal = signal) {
    const body = JSON.stringify(content)
    if (body && new TextEncoder().encode(body).length > 65536)
      throw Object.assign(new Error('Message exceeds 64 KiB'), { status: 413 })
    async function perform(token) {
      const response = await fetch('/_matrix/client/' + path, {
        method,
        signal: requestSignal,
        redirect: 'error',
        credentials: 'omit',
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          ...(space && { 'X-Lab-Id': space }),
        },
        body,
      })
      if (!response.ok)
        throw Object.assign(new Error('Matrix request failed'), { status: response.status })
      return response
    }
    if (session.authorized) return session.authorized(perform)
    return perform(session.getToken ? await session.getToken() : session.access_token)
  }
  const api = async (method, path, content) => (await request(method, 'v3/' + path, content)).json()
  async function resolveLinkPreview(url, { signal: messageSignal, mode = 'text' }) {
    if (linkPreviewMode(mode) === 'url' || !canPreviewLink(url)) return null
    const query = new URLSearchParams({ url })
    if (mode === 'image') query.set('org.mieweb.superchat.mode', mode)
    const pending = AbortSignal.any([signal, messageSignal])
    pending.throwIfAborted()
    const response = await request('GET', 'v1/media/preview_url?' + query, undefined, pending)
    const data = await response.json()
    const text = (key) =>
      typeof data?.[key] === 'string' ? data[key].trim() || undefined : undefined
    const title = text('og:title')
    if (!title) return null
    const preview = { title, description: text('og:description'), siteName: text('og:site_name') }
    if (mode !== 'image') return preview

    const media = /^mxc:\/\/([^/]+)\/([A-Za-z0-9_-]{32})$/.exec(text('og:image') ?? '')
    if (!media || media[1] !== session.user_id.slice(session.user_id.indexOf(':') + 1))
      return preview
    const path =
      'v1/media/thumbnail/' +
      encodeURIComponent(media[1]) +
      '/' +
      media[2] +
      '?width=640&height=360&method=scale'
    pending.throwIfAborted()
    try {
      const image = await readThumbnail(await request('GET', path, undefined, pending))
      if (image) return { ...preview, image, imageAlt: text('og:image:alt') }
    } catch {
      // A missing or expired thumbnail leaves the text card usable.
      pending.throwIfAborted()
    }
    return preview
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
      if (page.end === from) throw new Error('Room history did not advance')
      from = page.end
    } while (from)
    return projectTimeline(roomId, events)
  }

  return {
    userId: session.user_id,
    resolveLinkPreview: linkPreviews ? resolveLinkPreview : undefined,
    async watch(update, status) {
      let cursor
      while (!signal.aborted) {
        try {
          const path = cursor ? 'sync?timeout=10000&since=' + encodeURIComponent(cursor) : 'sync'
          const result = await api('GET', path)
          const reset = result['org.mieweb.superchat.reset'] === true
          const left = result.rooms?.leave?.[roomId]
          const page = result.rooms?.join?.[roomId]?.timeline
          if (
            reset ||
            left ||
            page?.limited ||
            page?.events.some((e) => e.type === 'm.room.redaction')
          )
            update(null)
          if (left || ((!cursor || reset) && !page)) throw new Error('Room unavailable')
          // A long poll can time out or change only a different room.
          if (!page) {
            cursor = result.next_batch
            status('Connected')
            continue
          }
          if (
            !cursor ||
            reset ||
            page.limited ||
            page.events.some((event) => event.type === 'm.room.member')
          )
            await refreshMembers?.()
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
    send(text, context, mode) {
      const parent = context.at(-1)
      return send('m.room.message', {
        ...messageContent(text, context, mode),
        ...(parent && { 'm.relates_to': { 'm.in_reply_to': { event_id: parent.event_id } } }),
      })
    },
    edit(id, text, context, mode) {
      return send('m.room.message', {
        msgtype: 'm.text',
        body: '* ' + text,
        'm.relates_to': { rel_type: 'm.replace', event_id: id },
        'm.new_content': messageContent(text, context, mode),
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

export async function archiveRequest(action, { space, transport }, roomId, file, signal) {
  const maxBytes = 1024 * 1024
  const tooBig = 'Choose a smaller archive. The upload limit is 1 MiB including the JSON wrapper.'
  let body = JSON.stringify({ space, roomId })
  if (action === 'import') {
    if (file.size > maxBytes) throw new Error(tooBig)
    let archive
    try {
      archive = JSON.parse(await file.text())
    } catch {
      throw new Error('Could not read the file. Choose a valid JSON archive.')
    }
    if (archive?.schema !== 'superchat/v1') throw new Error('Choose a superchat/v1 JSON archive.')
    body = JSON.stringify({ archive, ...newWorkspace(transport) })
    if (new TextEncoder().encode(body).length > maxBytes) throw new Error(tooBig)
  }
  const response = await labRequest(action, body, {
    prepare: action === 'import' && transport === 'matrix',
    signal,
  })
  if (response.status === 413) throw new Error(tooBig)
  if (response.status === 404)
    throw new Error('The room is unavailable or has expired. Open fresh samples to continue.')
  if (!response.ok) {
    if (response.status >= 500 || response.status === 429)
      throw new Error('The lab is busy or a backend is unavailable. Please retry.')
    throw new Error(
      action === 'import'
        ? 'The lab could not replay this archive. Check the participants, action order and revision references.'
        : 'This history cannot be represented safely in superchat/v1. Redactions, unknown context or unsupported reply relationships can prevent export and comparison.',
    )
  }
  const data = await response.json()
  if (
    action === 'compare' &&
    (!Array.isArray(data.results) ||
      data.results.length !== 3 ||
      !['hono', 'fastify', 'meteor'].every((engine) =>
        data.results.some((item) => item.engine === engine && typeof item.match === 'boolean'),
      ))
  )
    throw new Error('The lab did not return results from all three backends. Compare again.')
  if (
    action === 'import' &&
    (!/^[a-f0-9]{32}$/.test(data.space) || !data.rooms?.[0]?.people?.length)
  )
    throw new Error('Could not open the imported room.')
  if (action === 'export' && data.schema !== 'superchat/v1')
    throw new Error('The server did not return a portable chat archive.')
  return data
}
