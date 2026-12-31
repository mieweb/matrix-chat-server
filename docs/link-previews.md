# Link previews

## Try Enterprise Health

Build the [launcher](launcher.md) and run `npm run chat -- --anon --link-previews`.
Paste `https://www.enterprisehealth.com` into the composer. Send it three times,
choosing a different presentation each time. Typing alone triggers no lookup.

| Choice         | What the reader sees                     | What the server fetches                                |
| -------------- | ---------------------------------------- | ------------------------------------------------------ |
| URL only       | The original link                        | Nothing                                                |
| Text (default) | Hostname, title and description          | Page metadata                                          |
| Image          | Text card and the Enterprise Health logo | Page metadata and one thumbnail source on a cache miss |

The card always opens the URL in the message. A missing or rejected image
leaves the text card usable. Editing out the link removes the card. The
launcher preserves the sender’s choice across edits, restarts and federation
using `org.mieweb.superchat.link_preview` on message content and
`m.new_content`. It stores `url`, `text` or `image`, never the image or
preview metadata. Older messages without a choice use Text. Other Matrix
clients may ignore this field and apply their own preview policy.

**Enable previews only with reader consent.** They are off by default. The flag
applies to local participants and is set at startup. LAN browser guests and the
public lab have previews disabled. Each peer controls its own lookups. A site
can learn the server’s network address, the requested path and when someone
opened a conversation, including a message from another server. Even a URL
without a query may contain a secret in the path. Keep previews off for
sensitive rooms and avoid recording request URLs in proxy access logs.

## Embed in a host

Set `urlPreview: true` on `createMatrixServer` for the built-in public reader.
Alternatively, use a trusted application catalog. The following example
requests bytes only when the sender chose Image.

```ts
const chat = createMatrixServer({
  serverName,
  storage,
  identity,
  urlPreview: async (url, { userId, ts, signal, mode }) => {
    if (url.hostname !== 'handbook.example.org') return null
    return handbook.lookup(url.pathname, { userId, ts, signal, includeImage: mode === 'image' })
  },
})
```

The resolver returns `null` or a title with optional `description`, `siteName`
and `image: { bytes: Uint8Array, type: string, alt?: string }`. The server
re-encodes those bytes. It calls the catalog for each request so per-account
permissions apply. Custom providers own their outbound network policy and
must stop work when the signal aborts.

### Matrix requests

The authenticated capabilities response advertises `m.preview_url.enabled`.
The host can deny `GET` on `['media', 'preview_url']` in `identity.authorize`.
This also prevents access to previously issued thumbnails. Hosts can separately
deny the thumbnail path. Both routes require the current user’s bearer token.

1. Call the [Matrix URL preview endpoint](https://spec.matrix.org/latest/client-server-api/#get_matrixclientv1mediapreview_url) with one encoded URL. Optional `ts` is in milliseconds. The built-in reader fetches the current page. A catalog can select an earlier version.
2. For Image, append `org.mieweb.superchat.mode=image`. Omit it for Text. URL only makes no request.
3. Resolve a returned local `og:image` through the [authenticated Matrix thumbnail endpoint](https://spec.matrix.org/latest/client-server-api/#get_matrixclientv1mediathumbnailservernamemediaid). The [launcher client](../examples/superchat/client.mjs) verifies the server name and bounds the response before passing a Blob to SuperChat. Never put access tokens in URLs.

```http
GET /_matrix/client/v1/media/preview_url?url=https%3A%2F%2Fwww.enterprisehealth.com&org.mieweb.superchat.mode=image
Authorization: Bearer <access token>
```

An excerpt of the response, with an illustrative local media ID, looks like this.

```json
{
  "og:title": "Enterprise Health | EHR for Employee Health & Occupational Medicine",
  "og:image": "mxc://chat.example.org/0123456789abcdef0123456789abcdef",
  "og:image:type": "image/jpeg",
  "og:image:width": 640,
  "og:image:height": 335,
  "og:image:alt": "Enterprise Health logo"
}
```

```http
GET /_matrix/client/v1/media/thumbnail/chat.example.org/0123456789abcdef0123456789abcdef?width=640&height=360&method=scale
Authorization: Bearer <access token>
```

Only the locally generated scale rendition is available. This endpoint does
not proxy arbitrary Matrix media, fetch a missing ID remotely or accept uploads.
On a miss or expiration, keep the text card. Use the same server instance
for both calls. A restart clears its in-memory cache.

## Capacitor and other native apps

A host that already fetches previews on the device can supply a resolver
directly to SuperChat. The browser-safe adapter below accepts a native app
bridge, checks the link and mode, and converts a bounded base64 JPEG to a Blob.
There is no background Matrix fallback or dependency on a Capacitor plugin.

```ts
import { nativePreviewResolver } from '@mieweb/matrix-chat-server/preview-link'

const resolveLinkPreview = nativePreviewResolver(async (request, signal) => {
  if (!settings.allowDevicePreviews || !approvedPages.has(request.url)) return null
  const id = crypto.randomUUID()
  const cancel = () => void AppPreviews.cancel({ id })
  signal.addEventListener('abort', cancel, { once: true })
  try {
    return await AppPreviews.lookup({ id, ...request })
  } finally {
    signal.removeEventListener('abort', cancel)
  }
})
```

`AppPreviews` represents **your app’s native implementation**. Its lookup accepts
`url` and `mode` and returns `title`, optional `description` and `siteName`, plus
`thumbnailJpegBase64` and `imageAlt` for Image. It must enforce approved
destinations, validated public addresses, response and pixel limits, cancellation
and credential isolation. The device’s address is visible to sites it contacts.
Ask the reader before enabling that mode. Pass this resolver to the
`resolveLinkPreview` prop and persist `meta.linkPreviewMode` from
`onMessageSent` on the message. Allow `blob:` in the WebView’s `img-src` policy.

## Built-in limits

- The page and image must use standard-port public HTTPS. Both connections reject IP literals, local names, credentials, queries and fragments and validate all resolved addresses at connection time. Neither forwards user credentials, follows redirects or loads scripts. The image may use a separately validated CDN.
- Read at most 128 KiB of uncompressed UTF-8 HTML. The title and description can fall back to HTML metadata. Only Image can request an image, at most 2 MiB of PNG, JPEG or WebP. Skip animation and reject dimensions above 4,096 per side or four million pixels.
- Run at most two decoder workers per process, with a two-second worker deadline. Re-encode to static JPEG, remove source metadata and fit within 640 × 360 without enlargement. Output is capped at 256 KiB.
- Coalesce concurrent public image requests. Store up to 64 successful cards for 15 minutes, with at most 256 authorized readers per card. Only accounts granted that preview can fetch its opaque ID. HTTP responses use `no-store`.
- Each server instance allows eight simultaneous lookups with five-second deadlines. Per minute, allow 30 lookups and 120 thumbnail reads per user and 240 lookups and 960 reads in aggregate. Multi-worker deployments need shared admission controls or session affinity and a shared implementation.
- The launcher and sandbox landing pages publish static project metadata. Invitation secrets, identities and conversation content never appear in those tags. Keep the invitation link itself private.
