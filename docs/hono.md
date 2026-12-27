# Hono with a local SQLite file

Run the [example](../examples/hono/server.mjs) from this checkout with Node 24.5 or later and a fresh file for synthetic data.

```sh
npm ci
npm run build
node examples/hono/server.mjs ./pilot.sqlite
node --test test/hono.test.mjs
```

The example uses [Hono's in-process request API](https://hono.dev/docs/guides/testing) to exchange a synthetic session, then prints the user ID returned by Matrix. It opens no network listener. The [tests](../test/hono.test.mjs) keep the host's health route, send a private message, close and reopen the database and retry the same transaction. The original event survives exactly once.

## Use an existing Hono app

Register the host's session middleware before calling `mountMatrix(app, { db, serverName, identity })`. The middleware must verify the host credential and set `c.set('session', verifiedSession)` on the current request. The exchange at `POST /chat/session` reads only that context value. Supply a trusted account lookup for `identity.authenticate` and check current account status in `identity.isActive`. Protect the route with HTTPS and the host's login controls, including CSRF protection for cookie sessions. Keep credentials out of logs.

The host passes the original Web Request for `/_matrix/client/*` to `chat.handle`. Leave its body unread and forward the Matrix bearer header intact. Keep the file and server name stable across restarts. Close the host's `DatabaseSync` connection after requests have drained.

## Serverless limits

This example needs Node's `node:sqlite` and a durable, writable filesystem. A temporary file can disappear on cold start, and separate instances can have separate files. For multiple instances use a [shared store with atomic conditional writes](storage.md). Set the client's sync timeout below the host's request deadline and resume from the last processed cursor. The pilot's size and privacy limits still apply. Use synthetic conversations only.

## Replay the five UI samples across installations

Start with the UI reference checkout in [issue #1](https://github.com/mieweb/matrix-chat-server/issues/1). Set `SUPERCHAT_SAMPLES` to its absolute `examples/superchat-lab/samples.mjs` file. This module is executable code, so use a trusted checkout. Set `MATRIX_CHIMERA_URI` to a dedicated test database as described in [storage](storage.md) and run `node --test test/archives.test.mjs` after building.

The test loads the fixtures through Fastify backed by ChimeraDB, exports each conversation, closes Fastify and imports the archives through Hono backed by SQLite. It checks wording, authors, revision order and review status, requires fresh IDs and timestamps, and excludes credentials.
