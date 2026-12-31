# Link previews

When you post a public guide in SuperChat, a card can show its title, description and actual hostname. Selecting the card opens the same URL as the message. Editing out the link removes the card. A lookup failure leaves the conversation usable.

## Try it locally

Build the [launcher](launcher.md) with the linked UI revision, then run `npm run chat -- --anon --link-previews`. Paste a public HTTPS URL such as `https://ogp.me/` on its own line. The launcher previews the first eligible link per message. The option applies to the local browser and is set at startup. Restart the server to change it. Guests connecting through the LAN listener and the public lab have previews disabled. Each peer makes its own choice.

**Leave previews off for sensitive conversations.** With previews enabled, opening a conversation can cause the server to fetch links, including links posted by other people or received over federation. A site can learn the server’s network address, the requested path and when the request occurred. Even a URL without a query can contain a secret in its path. Review proxy access logs and avoid recording preview request URLs.

## Embed in an application

Pass `urlPreview: true` to `createMatrixServer` for the built-in reader. Omit it to disable previews. For a private catalog, provide a resolver instead. This example makes no network requests.

```ts
const chat = createMatrixServer({
  serverName,
  storage,
  identity,
  urlPreview: async (url, { userId, ts, signal }) => {
    if (url.hostname !== 'handbook.example.org') return null
    return handbook.lookup(url.pathname, { userId, ts, signal })
  },
})
```

A resolver returns `{ title, description?, siteName? }` or `null`. Honor the abort signal and enforce your own access controls. A custom network client must also enforce its own DNS, address, redirect, credential and response size policy. Prefer a trusted catalog when possible.

The authenticated capabilities response advertises `m.preview_url.enabled` for the caller. The host can deny access through `identity.authorize` for method `GET` and path `['media', 'preview_url']`. After authorization, the [Matrix preview endpoint](https://spec.matrix.org/v1.20/client-server-api/#get_matrixclientv1mediapreview_url) accepts one encoded URL and an optional timestamp in milliseconds. The built-in reader fetches the current page. A custom resolver can use `ts` to choose an earlier version.

```http
GET /_matrix/client/v1/media/preview_url?url=https%3A%2F%2Fhandbook.example.org%2Farrival
Authorization: Bearer <access token>
```

```json
{
  "og:title": "Saturday clinic arrival guide",
  "og:site_name": "Volunteer handbook",
  "og:description": "Pick up your badge at the welcome desk before the 8 AM briefing."
}
```

Pass the mapped text to SuperChat through `resolveLinkPreview`. The [launcher client](../examples/superchat/client.mjs) shows how to reuse an authenticated session and cancel a lookup on an edit or room change. If you get an empty object or an error, omit the card. The server sets `Cache-Control: no-store`. Previews are never written to room history or sent to federated peers.

## Limits and privacy

- Both provider modes restrict input to HTTPS domain names on the standard port. URLs longer than 2,048 characters, IP addresses, local names, credentials, query strings and fragments are excluded.
- The built-in reader checks public addresses at connection time. It sends no user credentials, follows no redirects and requests no images, scripts or other subresources. It inspects up to 128 KiB of uncompressed UTF-8 HTML for Open Graph text, with fallback to the HTML title and description. It ignores any replacement destination.
- Each server instance allows 30 requests per user per minute and eight simultaneous lookups in total. Requests carry a five-second deadline. Provide shared admission controls at the host if you use multiple workers.
- The launcher and sandbox HTML contain static project metadata. A crawler sees a generic title and public banner. Invitation secrets, names, room content and server addresses are absent from the tags. Treat the invitation link itself as private even when a preview looks generic.
