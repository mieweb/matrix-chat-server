import { once } from 'node:events'
import { canPreviewLink } from './preview-link.js'
import { MatrixError } from './errors.js'
import { openGraph } from './open-graph.js'
import { previewCache, type Card } from './preview-cache.js'
import { thumbnail } from './thumbnail.js'

export interface UrlPreview {
  title: string
  description?: string
  siteName?: string
  /** Optional raster input, always decoded and re-encoded before delivery. */
  image?: { type: string; bytes: Uint8Array; alt?: string }
}

export type UrlPreviewResolver = (
  url: URL,
  context: { userId: string; ts?: number; signal: AbortSignal; mode: 'text' | 'image' },
) => Promise<UrlPreview | null>

const mediaPrefix = '/_matrix/client/v1/media/'
const invalid = () => new MatrixError(400, 'M_INVALID_PARAM', 'Invalid preview request')
const denied = () => new MatrixError(403, 'M_FORBIDDEN', 'Preview unavailable for this URL')
const limited = () => new MatrixError(429, 'M_LIMIT_EXCEEDED', 'Preview request limit reached')

export function previewRoute(pathname: string) {
  if (!pathname.startsWith(mediaPrefix)) return
  const path = pathname.slice(mediaPrefix.length)
  if (path === 'preview_url') return ['media', 'preview_url']
  const match = /^thumbnail\/([^/]+)\/([\w-]{32})$/.exec(path)
  if (!match) return
  try {
    return ['media', 'thumbnail', decodeURIComponent(match[1]), match[2]]
  } catch {
    throw invalid()
  }
}

function parameter(query: URLSearchParams, key: string) {
  const values = query.getAll(key)
  if (values.length > 1) throw invalid()
  return values[0] as string | undefined
}

function text(value: unknown, limit: number) {
  if (typeof value !== 'string') return undefined
  const plain = value.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, ' ').trim()
  return Array.from(plain).slice(0, limit).join('') || undefined
}

function textCard(preview: UrlPreview | null): Card {
  const title = text(preview?.title, 180)
  if (!title) return { fields: {} }
  return {
    fields: {
      'og:title': title,
      'og:description': text(preview?.description, 360),
      'og:site_name': text(preview?.siteName, 80),
    },
  }
}

async function card(
  preview: UrlPreview | null,
  mode: 'text' | 'image',
  signal: AbortSignal,
): Promise<Card> {
  const result = textCard(preview)
  if (!result.fields['og:title']) return result
  const input = preview?.image
  if (mode === 'image' && input?.bytes instanceof Uint8Array) {
    const image = await thumbnail(input.bytes, input.type, signal)
    if (image) {
      result.image = image
      result.fields['og:image:alt'] = text(input.alt, 180)
    }
  }
  return result
}

function requestBudget() {
  const windows = new Map<string, { until: number; lookup: number; read: number }>()
  let global = { until: 0, lookup: 0, read: 0 }
  return (userId: string, kind: 'lookup' | 'read') => {
    const now = Date.now()
    for (const [id, window] of windows) {
      if (window.until > now) break
      windows.delete(id)
    }
    const fresh = () => ({ until: now + 60_000, lookup: 0, read: 0 })
    if (global.until <= now) global = fresh()
    const window = windows.get(userId) ?? fresh()
    const limit = kind === 'lookup' ? 30 : 120
    if (
      window[kind] >= limit ||
      global[kind] >= limit * 8 ||
      (!windows.has(userId) && windows.size >= 4096)
    )
      throw limited()
    windows.set(userId, window)
    window[kind]++
    global[kind]++
  }
}

export function urlPreviews(option: boolean | UrlPreviewResolver | undefined, serverName: string) {
  if (!option) return
  const cache = previewCache(serverName)
  const admit = requestBudget()
  let active = 0

  async function lookup(query: URLSearchParams, userId: string, requestSignal: AbortSignal) {
    const raw = parameter(query, 'url')
    const timestamp = parameter(query, 'ts')
    const mode = parameter(query, 'org.mieweb.superchat.mode') ?? 'text'
    if (!raw || raw.length > 2048 || (mode !== 'text' && mode !== 'image')) throw invalid()
    const ts = timestamp === undefined ? undefined : Number(timestamp)
    if (timestamp !== undefined && (!/^\d+$/.test(timestamp) || !Number.isSafeInteger(ts)))
      throw invalid()
    const url = URL.parse(raw)
    if (!url) throw invalid()
    if (!canPreviewLink(raw)) throw denied()
    if (active >= 8) throw limited()
    admit(userId, 'lookup')
    active++
    const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(5000)])
    try {
      signal.throwIfAborted()
      if (option === true && mode === 'image') {
        const result = await cache.shared(url.href, signal, async (shared, fallback) => {
          const preview = await openGraph(url, shared, mode, (page) => {
            fallback.fields = textCard(page).fields
          })
          return card(preview, mode, shared)
        })
        return requestSignal.aborted ? {} : cache.grant(result, userId)
      }
      const cancelled = once(signal, 'abort').then(() => null)
      const work =
        typeof option === 'function'
          ? option(url, { userId, ts, signal, mode })
          : openGraph(url, signal, mode)
      const result = await card(await Promise.race([work, cancelled]), mode, signal)
      return requestSignal.aborted ? {} : cache.grant(cache.store(result), userId)
    } catch {
      throw new MatrixError(502, 'M_UNKNOWN', 'Preview provider unavailable')
    } finally {
      active--
    }
  }

  function read(server: string, id: string, query: URLSearchParams, userId: string) {
    admit(userId, 'read')
    for (const name of ['width', 'height']) {
      const size = parameter(query, name)
      if (!size || !/^[1-9]\d{0,4}$/.test(size)) throw invalid()
    }
    if ((parameter(query, 'method') ?? 'scale') !== 'scale') throw invalid()
    return cache.read(server, id, userId)
  }
  return { lookup, read }
}
