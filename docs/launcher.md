# Start SuperChat with mxchat

Use Node.js 24 or later. The launcher is a private pilot for synthetic messages. Build it once with the [SuperChat UI checkout](https://github.com/mieweb/ui/tree/44cde38394b76fc2c88880485a40dc128d1d6e34) at that revision, dependencies installed and its distribution built. The UI directory must contain `dist/components/SuperChat/index.js` and `dist/styles.css`.

```sh
npm ci
export MIEWEB_UI_PATH=/absolute/path/to/ui
npm run pack:chat
npm run chat -- --anon --room engineering
```

The browser opens on this computer. Pick a display name. Open the printed URL in a second browser profile to join as another person. Send a question and two replies, then edit the question. Inspect **Edited** for the original version and timestamps. The reply author can reconfirm one reply or both. Reopen the same URL after a restart to check that the history and decisions survived.

To [host or join a group conversation](launcher-pairing.md), start with `mxchat invite --anon --room design` on the owner’s computer and `mxchat join --anon` on the guest’s. Each server keeps its own copy of the shared history. You can host and join several rooms from the same profile.

To see [Open Graph cards](link-previews.md), start with `npm run chat -- --anon --link-previews`. Paste `https://www.enterprisehealth.com` and choose URL only, Text or Image before sending. Opening the conversation may contact that site from this computer. Leave the flag off for private or offline rooms.

## Private package verification

Run `sh browser/check.sh` with the same UI checkout. It builds the launcher, installs the archive offline into an empty cache and tests the installed command and browser. The archive remains private and marked `UNLICENSED`. See [the pilot decision record](https://github.com/mieweb/mxchat/issues/28) for distribution and deployment review.

SuperChat is part of [@mieweb/ui](https://github.com/mieweb/ui) by Medical Informatics Engineering, LLC. The installed package includes the UI terms in `LICENSES/mieweb-ui.txt`, JavaScript notices in `LICENSES/browser.md` and the Tailwind CSS notice in `LICENSES/tailwindcss.txt`. The bundled OpenID Connect and HTML parser dependencies keep their license files in their package directories.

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
  --link-previews      Let the server fetch public HTTPS links for local previews
  --no-open            Print the URL without opening a browser

Host and join rooms on a private network
  mxchat invite --anon --room design   Open a shared room (default Shared)
  mxchat join --anon                   Paste a federation invitation when prompted
  Use --oidc ISSUER --client-id ID in place of --anon for OIDC.
  Both commands start or reuse one local server and enable its peer listener.
  If prompted, enter your own code under Room members → Connect terminal.
  Host sends the printed mxchat://join#… invitation privately to the guest.
  Guest pastes it within five minutes, then reviews each prompt before typing
  send and allow. The owner can share your identity and server address with
  current and future members of this room.
  Compare fingerprints on a trusted call before both typing yes.

Continue with the running server in a second terminal
  mxchat invite --room design    Owner issues a fresh invitation per person
  mxchat join                    Accept another room using the same profile
  Finish or decline one invitation before starting another.

Network options
  --lan                Enable HTTPS for invited guests and Matrix peers
  --peer-only          Enable HTTPS for peers and keep the browser local
  --address IP         Select a private IPv4 address
  --lan-port PORT      Choose the HTTPS port (default 8788)
  --tls-cert FILE --tls-key FILE    Supply a certificate and key

Manage rooms and peers on the running server
  mxchat attach [--name NAME]    Connect this terminal
  mxchat rooms                   List room IDs. Use --room ID for duplicate names.
  mxchat who --room design       List members and full Matrix user IDs
  mxchat talk --room design "text"
  mxchat share | revoke ID
  mxchat pair | connect | accept | approve | decline
  mxchat status [--peer SERVER]  Inspect links and introduced servers
  mxchat retry                   Retry delivery and history repair
  mxchat pause --peer SERVER     Pause direct traffic across all shared rooms
  mxchat resume --peer SERVER    Resume direct traffic to this server
  mxchat remove --room NAME --member FULL_MXID    Owner removes one member
  mxchat disconnect --peer SERVER                 Permanently revoke a server
  Use --data-dir PATH for a custom or temporary profile.

  mxchat --help federation      Read the pairing and privacy guide
```

## Take the room offline

Transfer only the locally built `mxchat-0.1.0-alpha.0.tgz` to a new project directory. No Node package registry, Synapse, Docker, UI source tree or database service is required there. Use the installed binary to avoid fetching an unrelated registry package.

```sh
npm install --offline --ignore-scripts --no-audit --no-fund ./mxchat-0.1.0-alpha.0.tgz
export PATH="$PWD/node_modules/.bin:$PATH"
mxchat --help
```

The PATH change applies to this terminal. Run `mxchat --anon` for a local room, or [share a room with another server](launcher-pairing.md#invite-someone-to-keep-a-local-copy).

### Run with npx

You can also skip the install step. Copy the same private tarball to both computers. Run each command from the directory containing the file on that computer. The explicit local path and `--offline` keep npm from fetching a package by name.

On Alice’s computer, run

```sh
npx --offline --yes --package=./mxchat-0.1.0-alpha.0.tgz mxchat invite --anon --room design
```

On Bob’s computer, run

```sh
npx --offline --yes --package=./mxchat-0.1.0-alpha.0.tgz mxchat join --anon
```

Each person connects their own terminal to SuperChat if prompted. Alice sends Bob only the printed `mxchat://join#…` invitation privately. Bob pastes it at the prompt within five minutes. [Review the room permissions and verify the fingerprints](launcher-pairing.md#invite-someone-to-keep-a-local-copy) before approving.

The default room is `general`. Use `--port 0` to select a free port. The browser keeps a device credential per installation and origin for up to 30 days. Use the same port and browser profile across restarts to keep your identity. Signing out revokes that device. Anonymous identities have no password recovery. An identical display name creates a different account.

## Storage and privacy

- The default listener accepts only `127.0.0.1`. Other local processes and users of this computer can join the active anonymous room and see its existing messages. Use a trusted computer. There is no service discovery or automatic federation.
- All rooms in a profile share one SQLite database, `~/.mxchat/chat.sqlite` by default. It holds events, room names, participants, device digests and the installation’s signing key. The directory can also contain `running.json` for local control, `terminal.json` for terminal access, and TLS certificate and key files. Protect the whole directory. The database is unencrypted. Stop the server before copying it.
- Use `--data-dir PATH` on every command to select another private directory. Only one server may own it at a time. To reopen an older installation, stop its launcher first and pass `--data-dir ~/.matrix-chat` with the original sign-in settings. mxchat does not move old profiles automatically. On the first start with a peer listener, the launcher migrates an existing pairing in place. The original pair stays private. To invite a group, create a new shared room and get each person’s consent to introductions.
- Use `--temporary` for a separate disposable directory. Stop with Ctrl+C or SIGTERM to erase that directory, including its account and signing keys. After a crash, verify the process has exited and manually remove only the exact temporary directory printed by that run. Other participants may keep copies.
- The standalone tarball includes the compiled SuperChat component. The ordinary library tarball remains independent. Distribution and production use need the [pilot approvals](https://github.com/mieweb/mxchat/issues/28).

## Reproduce the browser exercise

With the same UI checkout and Playwright Chromium installed, run `sh browser/check.sh`. The script installs the tarball into an empty directory with an empty offline npm cache and runs two browser profiles with external page requests blocked. Set `MATRIX_CHAT_EVIDENCE` to a directory to save screenshots.

## Use the terminal

Leave the host running and open a second terminal on the same computer. Use the installed binary as `mxchat` below. Append `--data-dir PATH` to every command for a non-default profile, including the printed path of a temporary profile.

1. Run `mxchat attach`. Enter the two-minute code in **Room members → Connect terminal** in your local SuperChat browser. Enter only a code from your own terminal. This creates a separate device credential for the same account. In anonymous mode, `mxchat attach --name Alex` creates a separate participant instead.
2. Run `mxchat rooms` to list your rooms and `mxchat who --room design` to see members, including those who are offline. When names match, copy the full room ID and quote it with single quotes after `--room`.
3. Send a line with `mxchat talk --room design "Coffee after standup?"`. Without `--room`, `who` and `talk` use the active local room. The message uses the first question's current revision. The browser shows the result in real time. Use the browser for edits or reconfirmation.

## Invite a browser on your LAN

Start with `mxchat --anon --lan`. If more than one private IPv4 interface is available, select one explicitly with `--address 192.168.1.5` (substitute your LAN IP). The new HTTPS listener defaults to port 8788. Use `--lan-port` to change it. The host's own browser and all administrative commands stay on loopback.

- For a certificate already trusted by the visitor, pass `--tls-cert chain.pem --tls-key private.key`. It must cover the selected IP. Otherwise OpenSSL creates a 90-day self-signed certificate specific to that IP in the private profile. On first use, transfer **only the public PEM** over a trusted channel. Compare its SHA-256 fingerprint with the host terminal in person, then configure trust for that exact certificate in the visitor's browser. If the browser cannot trust a leaf certificate, use a certificate issued by a CA the device already trusts. Never bypass browser verification. A changed address or certificate requires checking trust again.
- Connect your terminal to the active room, then run `mxchat share`. Send the printed link privately. Anyone holding it can redeem it once within five minutes for their own device. It grants access to the room's **full earlier history**. The fragment is removed before the browser loads the conversation. Run the printed `mxchat revoke ID` command before redemption to invalidate a link. Stopping the host expires outstanding links.
- The visitor installs no chat software. The host retains the history. Existing sessions can reconnect when the same host and room return. Revoking an unused invitation cannot erase a delivered copy or revoke a joined member. The room name is visible to anyone who can reach the LAN listener.

## Share a room with other installations

Follow the [invitation and verification guide](launcher-pairing.md). The owner can repeat `mxchat invite --room design` for each new person. Each guest approves the owner’s introductions for that room. Once the servers have exchanged membership and connection details, guests can sync directly while the owner is offline. Other rooms keep their own memberships.

“Local server connected” describes the browser connection. Use `mxchat status` to find the server name in a `peer` field. A pause affects that server across rooms. A removal affects one member of one room. See the [three-person example](launcher-pairing.md#add-a-third-person-and-a-second-room) and [recovery and removal instructions](launcher-pairing.md#recovery-and-removal).

## Use your own identity provider

Start with `--oidc ISSUER --client-id ID` in place of `--anon` and follow the [OpenID Connect setup](launcher-oidc.md). Discovery runs before the launcher opens listeners. Use a separate profile for each sign-in configuration. To authorize a terminal, run `mxchat attach` and approve its code in your signed-in browser. Anonymous registration by name stays disabled.

## Review results

The [acceptance record](../browser/evidence/README.md) includes the tested revisions, browser screenshots, independent Matrix client exchange and remaining two-computer checks.
