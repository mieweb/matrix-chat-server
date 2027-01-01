# Local Matrix media with MX Vault

A host can accept files larger than 64 KiB without putting file bytes in the
room timeline. Upload the bytes once, then put the returned `mxc://` reference
in a normal message. This uses the [Matrix content repository API](https://spec.matrix.org/v1.20/client-server-api/#content-repository).
No Matrix extension or protocol change is required.

## Enable a private store

Install the MX Vault 0.10.0 tarball in your host while it is unreleased.
Both `@mieweb/mxvault` and its compatibility name `@mieweb/pulsevault`
expose the same `/core` and `/media` entry points. Use either name consistently.

```ts
import { createMatrixServer } from '@mieweb/matrix-chat-server'
import { createLocalStorage } from '@mieweb/mxvault/core'
import { createMXVaultMedia } from '@mieweb/mxvault/media'

const vault = createLocalStorage({ workspaceDir: './private-media' })
await vault.initialize?.()
const chat = createMatrixServer({
  serverName: 'chat.example',
  identity, // the host's authenticated account bridge
  storage, // durable Matrix sessions, rooms and media metadata
  media: {
    store: createMXVaultMedia(vault),
    maxUploadSize: 32 * 1024 * 1024,
  },
})
```

The example chooses a 32 MiB upload limit. A host can use `await createS3Storage(...)`
instead of local disk. Initialize the adapter once and call `await vault.shutdown?.()`
after requests drain. If a Fastify Vault plugin owns the same storage instance,
let it initialize and close that instance. Keep the workspace or bucket private.
A Matrix-only installation does not need the Pulse TUS routes.

- **Fastify** mounts the routes through `await app.register(chat.fastify())`.
- **Hono** can pass the original Web request to `chat.handle` for both
  `/_matrix/client/*` and `/_matrix/media/*`. See the [Hono example](../examples/hono/server.mjs).
- **Meteor** can pass `media` in the same options object to the server and
  [Connect bridge](../examples/meteor/server/mount.mjs). Mount it before body parsers.

Omitting `media` leaves attachment endpoints and media message types disabled.
[Link previews](link-previews.md) have an independent `urlPreview` option and
a separate, short-lived thumbnail cache.
The launcher does not automatically configure a store.

## Upload and share

Use the same Matrix bearer token on each request. Never put it in the URL.
For a browser client, `file` below is a user-selected File.

```js
import { mxcDownloadPath } from '@mieweb/matrix-chat-server/mxc'

const headers = { authorization: 'Bearer ' + accessToken }
const response = await fetch('/_matrix/media/v3/upload?filename=' + encodeURIComponent(file.name), {
  method: 'POST',
  headers: { ...headers, 'content-type': file.type || 'application/octet-stream' },
  body: file,
})
if (!response.ok) throw new Error('Upload failed')
const { content_uri } = await response.json()
const message = {
  msgtype: 'm.image',
  body: file.name,
  url: content_uri,
  info: { size: file.size, mimetype: file.type },
}
// Send message with the normal m.room.message endpoint and a fresh transaction ID.
// A reader with access can fetch the attachment through their own homeserver.
const download = await fetch(mxcDownloadPath(message.url), { headers })
if (!download.ok) throw new Error('Download failed')
const image = await download.blob()
```

Local rooms accept `m.image`, `m.audio`, `m.video` and `m.file` with a nonempty
`body` and a local `url`. The original event carries the reference through
history and sync. `projectTimeline` exposes it as `metadata.media`. An application
can use `m.file` for a large tool result and keep only its reference in the
conversation. The server does not capture tool calls automatically.

| Request                                                                     | Result                                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `GET /_matrix/client/v1/media/config`                                       | Configured limit in `m.upload.size`                                                  |
| `POST /_matrix/media/v3/upload`                                             | Stores the raw body and returns `content_uri`                                        |
| `POST /_matrix/media/v1/create`                                             | Reserves an ID for one hour and returns `content_uri` and `unused_expires_at`        |
| `PUT /_matrix/media/v3/upload/{serverName}/{mediaId}`                       | The reserving user can fill the ID once. A concurrent or repeated write returns 409. |
| `GET /_matrix/client/v1/media/download/{serverName}/{mediaId}[/{fileName}]` | Returns the original bytes. Pending media returns 504 to an authorized reader.       |

## Access and operational limits

The host's `identity.authorize` receives paths such as `['media', 'upload']`
and `['media', 'download', serverName, mediaId]`. The uploader can read their
own media. Another user must be joined to a local room where the uploader
posted that URL in an unredacted media message and the host allows message
history. Anyone else's repost grants no access. The check reads current room
history on each recipient download. Redacting the last such message or leaving
the last qualifying room revokes that access. Neither action deletes the object.

Matrix uses full-body HTTP uploads and whole-object downloads here. For
resumable Pulse uploads, mount the separate MX Vault TUS adapter on
`/mxvault` and `/pulsevault`. The Matrix store uses private object keys
outside the Pulse artifact index. TUS upload URLs and signed view links
are distinct from MXC references. Remote media, attachment thumbnails, range responses,
encrypted attachments and media edits are outside this local pilot.

Enforce account quotas and rate limits at the host. The media limit is checked
as bytes arrive, including when the client omits Content-Length. MX Vault stages
unknown-length uploads in private temporary files. Back up the media objects
and Matrix metadata together. Plan retention for unused uploads, expired
reservation rows and orphan objects after interrupted writes. Pulse's sweeper
does not manage them.

## Verify the packed integration

Run `npm run pack:packages` in the Vault checkout. In mxchat, pass the two
resulting archives to the test. Adjust the paths for your checkout.

```sh
npm run test:mxvault -- ../mxvault/mieweb-mxvault-0.10.0.tgz ../mxvault/mieweb-pulsevault-0.10.0.tgz
```

The test installs the packed server and both Vault names into an isolated
host, transfers a file larger than 1 MiB, checks recipient access and redacts
the message. The regular test suite runs without a Vault dependency.
