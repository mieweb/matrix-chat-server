import type { IncomingMessage } from 'node:http'
import https from 'node:https'
import { MIMEType } from 'node:util'
import type { DefaultTreeAdapterMap } from 'parse5'
import { federationEndpoint } from './federation/network-policy.js'
import { acceptedImageTypes, maxImageBytes } from './thumbnail.js'
import { canPreviewLink } from './preview-link.js'
import type { UrlPreview } from './url-preview.js'

function metadata(head: DefaultTreeAdapterMap['element'] | null) {
  const fields = new Map<string, string>()
  let fallback = ''
  for (const node of head?.childNodes ?? []) {
    if (!('tagName' in node)) continue
    if (node.tagName === 'title') {
      fallback ||= node.childNodes.find((child) => 'value' in child)?.value.trim() ?? ''
    }
    if (node.tagName !== 'meta') continue
    const attr = (name: string) => node.attrs.find((a) => a.name === name)?.value.trim()
    const key = (attr('property') || attr('name'))?.toLowerCase()
    const value = attr('content')
    if (key && value && !fields.has(key)) fields.set(key, value)
  }
  const title = fields.get('og:title') || fallback
  if (!title) return null
  return {
    imageUrl:
      fields.get('og:image:secure_url') || fields.get('og:image') || fields.get('og:image:url'),
    imageAlt: fields.get('og:image:alt'),
    title,
    description: fields.get('og:description') || fields.get('description'),
    siteName: fields.get('og:site_name'),
  }
}

// The connection uses the same public-only DNS policy for the page and its
// image. Never forward request headers or credentials, even across origins.
async function download<T>(
  url: URL,
  signal: AbortSignal,
  accept: string,
  read: (response: IncomingMessage, type: MIMEType) => Promise<T | null>,
): Promise<T | null> {
  let response: IncomingMessage | undefined
  try {
    const { lookup } = federationEndpoint(url.origin)
    signal.throwIfAborted()
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      https
        .request(
          url,
          {
            lookup,
            agent: false,
            signal,
            headers: { accept, 'accept-encoding': 'identity' },
          },
          resolve,
        )
        .on('error', reject)
        .end()
    })
    if (response.statusCode !== 200) return null
    const encoding = response.headers['content-encoding'] ?? 'identity'
    if (encoding.toLowerCase() !== 'identity') return null
    return await read(response, new MIMEType(response.headers['content-type'] ?? ''))
  } catch {
    return null
  } finally {
    response?.destroy()
  }
}

async function page(response: IncomingMessage, type: MIMEType) {
  const { Parser, defaultTreeAdapter } = await import('parse5')
  const charset = type.params.get('charset')?.toLowerCase() ?? 'utf-8'
  if (type.essence !== 'text/html' || !['utf-8', 'utf8'].includes(charset)) return null

  // Let the HTML parser identify the real end of the head, even if a script
  // or comment contained a literal closing tag. Never request subresources.
  let complete = false
  const parser = new Parser<DefaultTreeAdapterMap>({
    treeAdapter: {
      ...defaultTreeAdapter,
      onItemPop(node) {
        if (node.tagName === 'head') {
          complete = true
          parser.tokenizer.pause()
        }
      },
    },
  })
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let remaining = 128 * 1024
  for await (const chunk of response) {
    const bytes = chunk.subarray(0, remaining)
    remaining -= bytes.length
    parser.tokenizer.write(decoder.decode(bytes, { stream: true }), false)
    if (complete || !remaining) break
  }
  // A byte cap can split a valid UTF-8 sequence. Flush only at EOF.
  if (!complete) parser.tokenizer.write(remaining ? decoder.decode() : '', true)
  return metadata(parser.headElement)
}

const acceptImages = acceptedImageTypes.join(', ')

async function raster(response: IncomingMessage, type: MIMEType) {
  if (
    !acceptedImageTypes.includes(type.essence) ||
    Number(response.headers['content-length']) > maxImageBytes
  )
    return null
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > maxImageBytes) return null
    chunks.push(chunk)
  }
  return { type: type.essence, bytes: Buffer.concat(chunks, size) }
}

export async function openGraph(
  url: URL,
  signal: AbortSignal,
  mode: 'text' | 'image',
  onText?: (page: UrlPreview) => void,
): Promise<UrlPreview | null> {
  const result = await download(url, signal, 'text/html', page)
  if (!result) return null
  const { imageUrl, imageAlt, ...text } = result
  if (mode !== 'image' || !imageUrl || imageUrl.length > 2048) return text
  const target = URL.parse(imageUrl, url)
  if (!target || !canPreviewLink(target.href)) return text
  onText?.(text)
  // A slow image should not hold a useful text preview until the overall deadline.
  const imageSignal = AbortSignal.any([signal, AbortSignal.timeout(3000)])
  const image = await download(target, imageSignal, acceptImages, raster)
  return image ? { ...text, image: { ...image, alt: imageAlt } } : text
}
