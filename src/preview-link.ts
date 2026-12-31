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
