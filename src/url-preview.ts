import { once } from 'node:events'
import { canPreviewLink } from './preview-link.js'
import { MatrixError } from './errors.js'
import { openGraph } from './open-graph.js'

export interface UrlPreview {
  title: string
  description?: string
  siteName?: string
}

export type UrlPreviewResolver = (
  url: URL,
  context: { userId: string; ts?: number; signal: AbortSignal },
) => Promise<UrlPreview | null>

export const previewPath = '/_matrix/client/v1/media/preview_url'
const invalid = () => new MatrixError(400, 'M_INVALID_PARAM', 'Invalid URL or timestamp')
const denied = () => new MatrixError(403, 'M_FORBIDDEN', 'Preview unavailable for this URL')
const limited = () => new MatrixError(429, 'M_LIMIT_EXCEEDED', 'Preview request limit reached')

function destination(query: URLSearchParams) {
  const [raw, extra] = query.getAll('url')
  const [timestamp, duplicate] = query.getAll('ts')
  if (!raw || raw.length > 2048 || extra !== undefined || duplicate !== undefined) throw invalid()
  const ts = timestamp === undefined ? undefined : Number(timestamp)
  if (timestamp !== undefined && (!/^\d+$/.test(timestamp) || !Number.isSafeInteger(ts)))
    throw invalid()
  const url = URL.parse(raw)
  if (!url) throw invalid()
  if (!canPreviewLink(raw)) throw denied()
  return { url, ts }
}

function text(value: unknown, limit: number) {
  if (typeof value !== 'string') return undefined
  const plain = value.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, ' ').trim()
  return Array.from(plain).slice(0, limit).join('') || undefined
}

export function urlPreviews(option: boolean | UrlPreviewResolver | undefined) {
  if (!option) return
  const resolve: UrlPreviewResolver =
    option === true ? (url, { signal }) => openGraph(url, signal) : option
  // Bound per-instance cost even when many different authenticated users open a room.
  const windows = new Map<string, { until: number; used: number }>()
  let active = 0
  return async (query: URLSearchParams, userId: string, requestSignal: AbortSignal) => {
    const { url, ts } = destination(query)
    const now = Date.now()
    for (const [id, window] of windows) {
      if (window.until > now) break
      windows.delete(id)
    }
    const window = windows.get(userId) ?? { until: now + 60_000, used: 0 }
    if (active >= 8 || window.used >= 30 || (!window.used && windows.size >= 4096)) throw limited()
    windows.set(userId, window)
    window.used++
    active++
    const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(5000)])
    try {
      signal.throwIfAborted()
      // Release the slot even if a custom provider ignores cancellation.
      const cancelled = once(signal, 'abort').then(() => null)
      const preview = await Promise.race([resolve(url, { userId, ts, signal }), cancelled])
      const title = text(preview?.title, 180)
      return title
        ? {
            'og:title': title,
            'og:description': text(preview?.description, 360),
            'og:site_name': text(preview?.siteName, 80),
          }
        : {}
    } catch {
      throw new MatrixError(502, 'M_UNKNOWN', 'Preview provider unavailable')
    } finally {
      active--
    }
  }
}
