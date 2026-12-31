import type { IncomingMessage } from 'node:http'
import https from 'node:https'
import { MIMEType } from 'node:util'
import type { DefaultTreeAdapterMap } from 'parse5'
import { federationEndpoint } from './federation/network-policy.js'
import type { UrlPreview } from './url-preview.js'

function metadata(head: DefaultTreeAdapterMap['element'] | null): UrlPreview | null {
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
    title,
    description: fields.get('og:description') || fields.get('description'),
    siteName: fields.get('og:site_name'),
  }
}

/** One credential-free HTTPS request. The socket's own lookup checks every DNS answer. */
export async function openGraph(url: URL, signal: AbortSignal): Promise<UrlPreview | null> {
  let response: IncomingMessage | undefined
  try {
    const { lookup } = federationEndpoint(url.origin)
    const { Parser, defaultTreeAdapter } = await import('parse5')
    signal.throwIfAborted()
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      https
        .request(
          url,
          {
            lookup,
            agent: false,
            signal,
            headers: { accept: 'text/html', 'accept-encoding': 'identity' },
          },
          resolve,
        )
        .on('error', reject)
        .end()
    })
    if (response.statusCode !== 200) return null
    const encoding = response.headers['content-encoding'] ?? 'identity'
    const type = new MIMEType(response.headers['content-type'] ?? '')
    const charset = type.params.get('charset')?.toLowerCase() ?? 'utf-8'
    if (
      type.essence !== 'text/html' ||
      encoding.toLowerCase() !== 'identity' ||
      !['utf-8', 'utf8'].includes(charset)
    )
      return null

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
    if (!complete) parser.tokenizer.write(decoder.decode(), true)
    return metadata(parser.headElement)
  } catch {
    // Network failures, timeouts and invalid pages leave the original link usable.
    return null
  } finally {
    response?.destroy()
  }
}
