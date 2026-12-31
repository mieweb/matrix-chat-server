# Meteor 3.6 host with MongoDB

[The server module](server/main.js) mounts the package at
`/_matrix/client` on Meteor's existing listener. Its private `matrix_state`
collection uses the host's MongoDB connection. No collection mutation
methods, publication, public sign-up or federation are enabled by the example.

For media, add the host's `media` store and size limit to `options` in
[`server/main.js`](server/main.js). The [HTTP adapter](server/mount.mjs)
then mounts `/_matrix/media` for uploads and streams authenticated downloads
under `/_matrix/client/v1/media`. Mount it before body parsers so the media
store receives the original bytes. Keep blob storage separate from `matrix_state`.

## Verify a packed build

Install Node 24, npm and the Meteor CLI. From the package root run

```sh
npm ci
archive=$(npm pack --silent)
sh examples/meteor/test.sh "$archive"
```

The script installs that tarball in a temporary app, starts Meteor and an
empty development MongoDB on loopback, and creates one test account with a
random password in the temporary copy. It checks anonymous denial, Meteor
Accounts login over DDP, device exchange, HTTP identity, room creation,
duplicate send, Unicode history and logout. It removes the temporary app
and database on exit. A first run may download Meteor packages.

To also verify the five [SuperChat replays](../replay/README.md), set
`SUPERCHAT_SAMPLES` to the absolute path of the trusted reference checkout's
`examples/superchat-lab/samples.mjs` before running the script. It executes
that module as JavaScript. Each participant signs in to a distinct temporary
Meteor account over DDP. The test replays through HTTP, exports the history,
imports it into a new room and checks the authors, edits and review status
with fresh event IDs and timestamps.

## Use an existing account

Keep your application's existing authentication and account creation policy.
Install the same tarball in the Meteor app and load the server module once.
Set a stable `serverName` before creating accounts. After the client signs
in to Meteor, request a Matrix session without passing any identity.

```js
const session = await Meteor.callAsync('matrix.exchange')
const response = await fetch('/_matrix/client/v3/account/whoami', {
  headers: { authorization: 'Bearer ' + session.access_token },
})
```

The method trusts only `this.userId`. Simple IDs such as `123` stay unchanged.
Mixed-case and other IDs use a reserved `=` prefix followed by the hex-encoded
UTF-8 ID. Renaming a user does not change the Matrix ID. A missing account
or the server-controlled `matrixDisabled: true` flag denies further access.

Keep device tokens private. Call `POST /_matrix/client/v3/logout` with the
device token when signing out. Ending a Meteor login alone does not revoke
an issued Matrix token. Use the host's persistent MongoDB for deployments
and see [storage limits](../../docs/storage.md) and the
[compatibility notes](../../docs/compatibility.md) before evaluating the pilot.
