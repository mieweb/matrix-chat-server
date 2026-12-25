# Matrix client interoperability

[The HTTPS test](../test/sdk.test.mjs) uses the unmodified
[matrix-js-sdk 45.4.0](https://www.npmjs.com/package/matrix-js-sdk/v/45.4.0)
as a development dependency. Run it with Node 24.5 or newer and OpenSSL 3 on
the path. The recorded run used Node 24.18.0.

```sh
npm ci
npm run build
node --test test/sdk.test.mjs
```

Fastify serves the host's discovery document and Matrix plugin on the same
ephemeral loopback port. OpenSSL creates a one-day certificate in memory.
The test worker trusts that certificate and verifies its address, then restores
its original trust list. No public DNS, federation or external login is used.

Alice and Sam redeem separate single-use host tickets through `m.login.token`.
The HTTPS tests cover two different reconnect paths.

- The SDK's continuous `startClient()` loop delivers an invitation, membership and
  text in both directions. Sam stops the client while Alice sends a message.
  A small `MemoryStore` subclass exposes the retained cursor to the SDK on
  restart. Sam receives the missed event once, followed by the next live event.
- A fresh SDK instance resumes the same device from a saved cursor using the
  SDK's HTTP API. Event lookup and paginated history agree with the resumed
  timeline. The test also retrieves a filter with an empty client cache.

The [browser verifier](../examples/superchat/README.md) runs a third exchange
between the real SuperChat panel and the SDK's live timeline. The panel flags
an ordinary Matrix message with no revision evidence as **Context unknown**.
The SDK receives the panel's reply with the same ID as the history endpoint.

## Requests observed

The HTTPS tests record methods, normalized paths and status codes at Fastify.
Headers, bodies and query strings are excluded. Dynamic IDs are replaced.
Startup originally stopped at missing push rules and then at filter creation.
The following requests succeeded with the pinned client.

```text
200 GET /.well-known/matrix/client
200 GET /_matrix/client/v3/capabilities
200 GET /_matrix/client/v3/joined_rooms
200 GET /_matrix/client/v3/login
200 GET /_matrix/client/v3/pushrules/
200 GET /_matrix/client/v3/rooms/{room}/event/{event}
200 GET /_matrix/client/v3/rooms/{room}/messages
200 GET /_matrix/client/v3/sync
200 GET /_matrix/client/v3/user/{user}/filter/{filter}
200 GET /_matrix/client/versions
200 POST /_matrix/client/v3/createRoom
200 POST /_matrix/client/v3/join/{room}
200 POST /_matrix/client/v3/login
200 POST /_matrix/client/v3/user/{user}/filter
200 PUT /_matrix/client/v3/rooms/{room}/send/m.room.message/{txn}
```

## What can be used

- **Explicit origin.** The SDK reads `/.well-known/matrix/client` with
  `getRawClientConfig`. The fixture compares the returned base URL with its
  trusted HTTPS origin before login. The test also verifies that
  `findClientConfig` returns `ERROR_UNSUPPORTED_HOMESERVER_SPEC_VERSION`.
  The pilot advertises no complete Matrix version. Never bypass that check
  for arbitrary homeservers.
- **[Sync filters](https://spec.matrix.org/v1.20/client-server-api/#filtering).**
  Use an empty object or a `room.timeline.limit` integer from 0 through 100.
  The initial request uses inline JSON. Later polls use an opaque filter ID.
  Filters persist per user on the same installation. Other fields are rejected.
  When a timeline is limited, use `prev_batch` to fetch earlier messages.
- **[Push rules](https://spec.matrix.org/v1.20/client-server-api/#push-rules).**
  Clients can read an empty global ruleset. It has no editable rules, push
  gateway or delivery service. The private SuperChat review outbox remains
  separate.
- **Scope.** Local unencrypted text only. These runs do not establish support
  for Element, encrypted rooms, media, federation or browser push. The anonymous
  public lab restricts its routes. Run the SDK tests against the local host.
