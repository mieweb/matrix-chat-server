import { assertServerName } from './server-name.js'

/** Parse an opaque MXC reference without treating its authority as a network target. */
export function parseMxc(uri: unknown) {
  if (typeof uri !== 'string') return
  const match = /^mxc:\/\/([^/]+)\/([a-zA-Z0-9_-]{1,255})$/.exec(uri)
  if (!match) return
  const [, serverName, mediaId] = match
  try {
    assertServerName(serverName)
  } catch {
    return
  }
  return { serverName, mediaId }
}

/** Path on the client's own homeserver. The caller supplies the Matrix bearer token. */
export function mxcDownloadPath(uri: string) {
  const parts = parseMxc(uri)
  if (!parts) throw new TypeError('Invalid MXC URI')
  return (
    '/_matrix/client/v1/media/download/' +
    encodeURIComponent(parts.serverName) +
    '/' +
    parts.mediaId
  )
}

export type MediaMessageType = 'm.image' | 'm.audio' | 'm.video' | 'm.file'

export function isMediaMessageType(value: unknown): value is MediaMessageType {
  return value === 'm.image' || value === 'm.audio' || value === 'm.video' || value === 'm.file'
}
