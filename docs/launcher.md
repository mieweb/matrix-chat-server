# Start SuperChat with mxchat

Use Node.js 24 or later. The launcher is a private pilot for synthetic messages. Build it once with the [SuperChat UI checkout](https://github.com/mieweb/ui/tree/20bf36ed22abf67d224ba0e071805d79fe25aa0e) at that revision, dependencies installed and its distribution built. The UI directory must contain `dist/components/SuperChat/index.js` and `dist/styles.css`.

```sh
npm ci
export MIEWEB_UI_PATH=/absolute/path/to/ui
npm run pack:chat
npm run chat -- --anon --room engineering
```

The browser opens on this computer. Pick a display name. Open the printed URL in a second browser profile to join as another person. Send a question and two replies, then edit the question. Inspect **Edited** for the original version and timestamps. The reply author can reconfirm one reply or both. Reopen the same URL after a restart to check that the history and decisions survived.

To [share a room with another installation](launcher-pairing.md), start with `mxchat invite --anon --room design` on the host and `mxchat join --anon` on the other computer. Both keep their own copy of the shared history. Use `mxchat attach` to connect a terminal to your local account.

## Command reference

`mxchat --help` displays this reference. Run `mxchat --help federation`
to read [how pairing works and who can read the messages](launcher-pairing.md)
from the installed package, even when offline.

```text
mxchat (--anon | --oidc ISSUER --client-id ID) [options]

Start a SQLite-backed SuperChat room on 127.0.0.1. Press Ctrl+C to stop.
  --room NAME          Choose a local room (default general)
  --port PORT          Use port 8787 by default, or 0 for an available port
  --data-dir PATH      Store chat.sqlite in this profile (default ~/.mxchat)
  --temporary          Erase a separate profile on normal exit
  --no-open            Print the URL without opening a browser

Share a room between two computers on a private network
  mxchat invite --anon --room design   Open a shared room (default Shared)
  mxchat join --anon                   Paste a federation invitation when prompted
  Use --oidc ISSUER --client-id ID in place of --anon for OIDC.
  Both start a local server or reuse one and enable its peer listener.
  With a running profile you can omit the sign-in options.

Network options
  --lan                Enable HTTPS for invited guests and Matrix peers
  --peer-only          Enable HTTPS for peers and keep the browser local
  --address IP         Select a private IPv4 address
  --lan-port PORT      Choose the HTTPS port (default 8788)
  --tls-cert FILE --tls-key FILE    Supply a certificate and key

Run in a second terminal with the same profile
  mxchat attach [--name NAME]    Connect this terminal
  mxchat rooms | who | talk "text"
  mxchat share | revoke ID
  mxchat pair | connect | accept | approve | decline
  mxchat status | retry | pause | resume | remove | disconnect
  Use --data-dir PATH for a custom or temporary profile.

  mxchat --help federation      Read the pairing and privacy guide
```

## Take the room offline

Transfer only the locally built `mxchat-0.1.0-alpha.0.tgz` to a new project directory. No Node package registry, Synapse, Docker, UI source tree or database service is required there. Use the installed binary to avoid fetching an unrelated registry package.

```sh
npm install --offline --ignore-scripts --no-audit --no-fund ./mxchat-0.1.0-alpha.0.tgz
./node_modules/.bin/mxchat --anon --no-open
```

For a one-off test from the directory containing the private tarball, use `npx --offline --yes --package=./mxchat-0.1.0-alpha.0.tgz mxchat --anon --port 0`. This uses the local package. No public npm release is required.

The default room is `general`. Use `--port 0` to select a free port. The browser keeps a device credential per installation and origin for up to 30 days. Use the same port and browser profile across restarts to keep your identity. Signing out revokes that device. Anonymous identities have no password recovery. An identical display name creates a different account.

## Storage and privacy

- The default listener accepts only `127.0.0.1`. Other local processes and users of this computer can join the active anonymous room and see its existing messages. Use a trusted computer. There is no service discovery or automatic federation.
- All rooms in a profile share one SQLite database, `~/.mxchat/chat.sqlite` by default. It holds events, room names, participants, device digests and the installation’s signing key. The directory can also contain `running.json` for local control, `terminal.json` for terminal access, and TLS certificate and key files. Protect the whole directory. The database is unencrypted. Stop the server before copying it.
- Use `--data-dir PATH` on every command to select another private directory. Only one server may own it at a time. To reopen an older installation, stop its launcher first and pass `--data-dir ~/.matrix-chat` with the original sign-in settings. mxchat does not move old profiles automatically.
- Use `--temporary` for a separate disposable directory. Stop with Ctrl+C or SIGTERM to erase that directory, including its account and signing keys. After a crash, verify the process has exited and manually remove only the exact temporary directory printed by that run. Other participants may keep copies.
- The standalone tarball includes the compiled SuperChat component. The ordinary library tarball remains independent. Distribution and production use need the [pilot approvals](https://github.com/mieweb/matrix-chat-server/issues/28).

## Reproduce the browser exercise

With the same UI checkout and Playwright Chromium installed, run `sh browser/check.sh`. The script installs the tarball into an empty directory with an empty offline npm cache and runs two browser profiles with external page requests blocked. Set `MATRIX_CHAT_EVIDENCE` to a directory to save screenshots.

## Use the terminal

Leave the host running and open a second terminal on the same computer. Use the installed binary as `mxchat` below. Append `--data-dir PATH` to every command for a non-default profile, including the printed path of a temporary profile.

1. Run `mxchat attach`. Enter the two-minute code in **Room members → Connect terminal** in your local SuperChat browser. Enter only a code from your own terminal. This creates a separate device credential for the same account. In anonymous mode, `mxchat attach --name Alex` creates a separate participant instead.
2. Run `mxchat rooms` and `mxchat who` to see your rooms and their members. Membership can include people who are offline.
3. Send a line with `mxchat talk "Coffee after standup?"`. It joins the conversation using the first question's current revision. The browser shows the result in real time. Use the browser for edits or reconfirmation.

## Invite a browser on your LAN

Start with `mxchat --anon --lan`. If more than one private IPv4 interface is available, select one explicitly with `--address 192.168.1.5` (substitute your LAN IP). The new HTTPS listener defaults to port 8788. Use `--lan-port` to change it. The host's own browser and all administrative commands stay on loopback.

- For a certificate already trusted by the visitor, pass `--tls-cert chain.pem --tls-key private.key`. It must cover the selected IP. Otherwise OpenSSL creates a 90-day self-signed certificate specific to that IP in the private profile. On first use, transfer **only the public PEM** over a trusted channel. Compare its SHA-256 fingerprint with the host terminal in person, then configure trust for that exact certificate in the visitor's browser. If the browser cannot trust a leaf certificate, use a certificate issued by a CA the device already trusts. Never bypass browser verification. A changed address or certificate requires checking trust again.
- Connect your terminal to the active room, then run `mxchat share`. Send the printed link privately. Anyone holding it can redeem it once within five minutes for their own device. It grants access to the room's **full earlier history**. The fragment is removed before the browser loads the conversation. Run the printed `mxchat revoke ID` command before redemption to invalidate a link. Stopping the host expires outstanding links.
- The visitor installs no chat software. The host retains the history. Existing sessions can reconnect when the same host and room return. Revoking an unused invitation cannot erase a delivered copy or revoke a joined member. The room name is visible to anyone who can reach the LAN listener.

## Pair with another installation

Follow the [invitation and verification guide](launcher-pairing.md). Both operators verify the endpoint, signing identity and shared fingerprint. The guest receives earlier messages in the designated shared room. Local-only rooms stay private. “Local server connected” describes the browser connection. Check delivery to the other computer with `mxchat status`.

## Use your own identity provider

Start with `--oidc ISSUER --client-id ID` in place of `--anon` and follow the [OpenID Connect setup](launcher-oidc.md). Discovery runs before the launcher opens listeners. Use a separate profile for each sign-in configuration. To authorize a terminal, run `mxchat attach` and approve its code in your signed-in browser. Anonymous registration by name stays disabled.

## Review results

The [acceptance record](../browser/evidence/README.md) includes the tested revisions, browser screenshots, independent Matrix client exchange and remaining two-computer checks.
