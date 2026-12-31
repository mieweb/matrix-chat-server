import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { MatrixError } from './errors.js'
import type { Thumbnail } from './thumbnail.js'

export interface Card {
  fields: Record<string, string | number | undefined>
  image?: Thumbnail
}

interface Entry {
  id: string
  expires: number
  card: Card & { image: Thumbnail }
  readers: Set<string>
  page?: string
}

// Store only the sanitized thumbnail and display text. Even for public pages,
// the media URL by itself is insufficient to read another account's preview.
export function previewCache(serverName: string) {
  const entries = new Map<string, Entry>()
  const pending = new Map<
    string,
    {
      controller: AbortController
      result: Promise<Entry | Card>
      fallback: Card
      readers: number
    }
  >()

  function store(card: Card, page?: string) {
    if (!card.image) return card
    const id = randomBytes(24).toString('base64url')
    const entry: Entry = {
      id,
      page,
      card: { fields: card.fields, image: card.image },
      readers: new Set(),
      expires: Date.now() + 15 * 60_000,
    }
    // At most 64 thumbnails of 256 KiB each. Insertion order also bounds age.
    if (entries.size >= 64) entries.delete(entries.keys().next().value!)
    entries.set(id, entry)
    return entry
  }

  // Only the built-in public reader can share results. An application
  // resolver may return different metadata for different identities.
  async function shared(
    page: string,
    signal: AbortSignal,
    load: (signal: AbortSignal, fallback: Card) => Promise<Card>,
  ) {
    for (const item of entries.values()) {
      if (item.expires <= Date.now()) entries.delete(item.id)
      else if (item.page === page) return item
    }
    let job = pending.get(page)
    if (!job) {
      const controller = new AbortController()
      // Each reader has its own deadline. Preserve the page text for a reader
      // that times out while a later reader can still get the image.
      const fallback: Card = { fields: {} }
      const result = load(controller.signal, fallback).then((card) =>
        controller.signal.aborted ? { fields: {} } : store(card, page),
      )
      job = { controller, result, fallback, readers: 0 }
      pending.set(page, job)
    }
    job.readers++
    try {
      return await Promise.race([job.result, once(signal, 'abort').then(() => job.fallback)])
    } finally {
      if (!--job.readers) {
        pending.delete(page)
        job.controller.abort()
      }
    }
  }

  function grant(result: Entry | Card, userId: string) {
    if (!('id' in result)) return result.fields
    const {
      readers,
      card: { image, fields },
    } = result
    if (!readers.has(userId) && readers.size >= 256) readers.delete(readers.keys().next().value!)
    readers.add(userId)
    return {
      ...fields,
      'og:image': 'mxc://' + serverName + '/' + result.id,
      'og:image:type': image.type,
      'og:image:width': image.width,
      'og:image:height': image.height,
      'matrix:image:size': image.bytes.byteLength,
    }
  }

  function read(server: string, id: string, userId: string) {
    const entry = entries.get(id)
    if (
      !entry ||
      entry.expires <= Date.now() ||
      server !== serverName ||
      !entry.readers.has(userId)
    )
      throw new MatrixError(404, 'M_NOT_FOUND', 'Thumbnail unavailable')
    const { type, bytes } = entry.card.image
    return new Response(Uint8Array.from(bytes), {
      headers: {
        'content-type': type,
        'content-length': String(bytes.byteLength),
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'same-origin',
        'content-disposition': 'inline; filename="preview.jpg"',
      },
    })
  }

  return { store, shared, grant, read }
}
