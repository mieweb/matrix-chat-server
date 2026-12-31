// Validate the whole token before disclosing any of it to Matrix. The server
// separately checks public DNS answers when it connects to the destination.
export function canPreviewLink(url: string): boolean {
  if (
    typeof url !== 'string' ||
    url.length > 2048 ||
    !/^https:\/\/[a-z0-9.-]+(?::443)?(?:\/[^?#\\\s]*)?$/i.test(url) ||
    /[\p{Cc}\p{Bidi_Control}<>"`]|%(?![\da-f]{2})/iu.test(url)
  )
    return false
  try {
    const { hostname, href } = new URL(url)
    return (
      href.length <= 2048 &&
      hostname.length <= 253 &&
      /\.[a-z]{2,}$/.test(hostname) &&
      !/\.(localhost|local|localdomain|internal|home|lan|arpa|onion|private|test|invalid)$/.test(
        hostname,
      ) &&
      hostname.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
    )
  } catch {
    return false
  }
}

/** A JSON-compatible response from an app's native preview service. */
export interface NativeLinkPreview {
  title: string
  siteName?: string
  description?: string
  thumbnailJpegBase64?: string
  imageAlt?: string
}

/** Adapt a trusted app bridge (for example Capacitor) without loading any Node modules.
 * The app owns consent, destination policy, bounded fetching and image processing.
 */
export function nativePreviewResolver(
  load: (
    request: { url: string; mode: 'text' | 'image' },
    signal: AbortSignal,
  ) => Promise<NativeLinkPreview | null>,
) {
  return async (url: string, { mode, signal }: { mode: 'text' | 'image'; signal: AbortSignal }) => {
    if (!canPreviewLink(url) || (mode !== 'text' && mode !== 'image') || signal.aborted) return null
    const page = await load({ url, mode }, signal)
    if (signal.aborted || typeof page?.title !== 'string' || !page.title.trim()) return null
    const preview = {
      title: page.title,
      description: typeof page.description === 'string' ? page.description : undefined,
      siteName: typeof page.siteName === 'string' ? page.siteName : undefined,
    }
    const jpeg = page.thumbnailJpegBase64
    const max = 256 * 1024
    if (mode === 'image' && typeof jpeg === 'string' && jpeg.length <= Math.ceil(max / 3) * 4) {
      try {
        const bytes = Uint8Array.from(atob(jpeg), (c) => c.charCodeAt(0))
        if (bytes.length <= max && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
          return {
            ...preview,
            image: new Blob([bytes], { type: 'image/jpeg' }),
            imageAlt: typeof page.imageAlt === 'string' ? page.imageAlt : undefined,
          }
      } catch {
        // Invalid bridge data degrades to the original text card.
      }
    }
    return preview
  }
}
