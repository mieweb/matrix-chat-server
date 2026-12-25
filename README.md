# Embedded Matrix chat server

Run a local Matrix client API on an application's existing HTTP listener. The host owns accounts and the call that exchanges an authenticated session for a device token. The package is an unpublished TypeScript pilot. Use synthetic accounts and conversations only.

## Run the Fastify example

With Node 24, run `npm ci`, `npm run check` and `npm run example`. Visit [the original health route](http://127.0.0.1:3000/health) and [the version endpoint](http://127.0.0.1:3000/_matrix/client/versions). The example binds to loopback and prints the verified Matrix user ID. It keeps the token private.

```ts
import { createMatrixServer, createMemoryStorage } from '@mieweb/matrix-chat-server'

const chat = createMatrixServer({
  serverName: 'hospital.example.org',
  storage: createMemoryStorage(),
  federation: false,
  identity: {
    authenticate: (session: AppSession) => accounts.verify(session),
    isActive: (id) => accounts.isEnabled(id),
  },
})
await app.register(chat.fastify())
```

Supply your own session type and account functions. Return `{ id }` from a trusted lookup, or `null` on failure. Select an immutable, unique local ID. After your application authenticates someone, call `chat.exchange(session)` on the server and give that user's device its own credentials over HTTPS. Never let the request choose the sender. Keep tokens out of application and reverse proxy logs.

See the [working example](examples/fastify/server.mjs), [compatibility and baseline](docs/compatibility.md) and [implementation checklist](https://github.com/mieweb/matrix-chat-server/issues/1).

## Account lifecycle

For an independent client, provide `identity.consumeLoginToken(ticket)`. Atomically consume a short-lived single-use ticket created by your host and return the verified application session. The package then offers [Matrix token login](https://spec.matrix.org/v1.20/client-server-api/#token-based-login). An app session, one-use ticket and device bearer token have distinct purposes. Do not send an app cookie as a Matrix access token.

Each exchange creates a fresh device and a one-hour token. The store keeps a digest of the token as the lookup key. Logout invalidates just that device. `identity.isActive(id)` must reflect the host's current account status. On account disablement, block login first and call `await chat.revokeUser(id)` before re-enabling access. For permanent deletion use `await chat.revokeUser(id, { retire: true })` and retain the tombstone. Never recycle local IDs. Use separate storage namespaces per installation.
