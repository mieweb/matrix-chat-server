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
Alice creates an invite-only room. Sam receives the invitation and joins.
In each direction, the recipient saves a sync cursor before the other person
sends text, reconnects with a fresh SDK instance for the same device, receives
the missed event once, and compares it with event lookup and room history.

## Requests observed

The test records distinct methods, normalized paths and status codes at Fastify.
It discards headers, bodies and query strings and replaces dynamic path IDs.

```text
200 GET /.well-known/matrix/client
200 GET /_matrix/client/versions
200 GET /_matrix/client/v3/login
200 POST /_matrix/client/v3/login
200 POST /_matrix/client/v3/createRoom
200 POST /_matrix/client/v3/join/{room}
200 GET /_matrix/client/v3/joined_rooms
200 GET /_matrix/client/v3/sync
200 PUT /_matrix/client/v3/rooms/{room}/send/m.room.message/{txn}
200 GET /_matrix/client/v3/rooms/{room}/event/{event}
200 GET /_matrix/client/v3/rooms/{room}/messages
404 GET /_matrix/client/v3/pushrules/
```

## Compatibility limits

- The pilot advertises no complete Matrix spec version. The SDK's
  [strict discovery](https://matrix-org.github.io/matrix-js-sdk/classes/matrix.AutoDiscovery.html#findClientConfig)
  rejected that response in a separate probe. The test uses the SDK's
  `getRawClientConfig`, checks the exact HTTPS origin and verifies the empty
  version list before logging in.
- The SDK's `getPushRules()` receives `M_UNRECOGNIZED`. The test records this
  missing startup dependency so the assertion can be updated when support lands.
  It uses the SDK's authenticated HTTP method for individual `/sync` calls.
  Continuous `startClient()` operation and full GUI clients such as Element
  remain unverified.
- The test covers local, unencrypted text. It does not exercise device keys,
  media, federation, push delivery or SuperChat's custom review UI.
