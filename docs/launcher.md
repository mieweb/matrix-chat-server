# Start SuperChat on one device

Use Node.js 24 or later. The launcher is a private pilot for synthetic messages. Build it once with the [SuperChat UI checkout](https://github.com/mieweb/ui/tree/20bf36ed22abf67d224ba0e071805d79fe25aa0e) at that revision, dependencies installed and its distribution built. The UI directory must contain `dist/components/SuperChat/index.js` and `dist/styles.css`.

```sh
npm ci
export MIEWEB_UI_PATH=/absolute/path/to/ui
npm run pack:chat
npm run chat -- --anon --room engineering
```

The browser opens on this computer. Pick a display name. Open the printed URL in a second browser profile to join as another person. Send a question and two replies, then edit the question. Inspect **Edited** for the original version and timestamps. The reply author can reconfirm one reply or both. Reopen the same URL after a restart to check that the history and decisions survived.

## Take the room offline

Transfer only the locally built `matrix-chat-0.1.0-alpha.0.tgz` to a new project directory. No Node package registry, Synapse, Docker, UI source tree or database service is required there. Use the installed binary to avoid fetching an unrelated registry package.

```sh
npm install --offline --ignore-scripts --no-audit --no-fund ./matrix-chat-0.1.0-alpha.0.tgz
./node_modules/.bin/matrix-chat --anon --no-open
```

The default room is `general`. Use `--port 0` to select a free port. The browser keeps a device credential per installation and origin for up to 30 days. Use the same port and browser profile across restarts to keep your identity. Signing out revokes that device. Anonymous identities have no password recovery. An identical display name creates a different account.

## Storage and privacy

- The default listener accepts only `127.0.0.1`. Other local processes and users of this computer can join the active anonymous room and see its existing messages. Use a trusted computer. There is no service discovery or automatic federation.
- The default profile is `~/.matrix-chat`. Use `--data-dir PATH` to select another private directory. Only one launcher may own a profile at a time. SQLite stores individual events, room names, opaque participants, device digests and the installation's signing key. Treat the whole directory as sensitive. The database is unencrypted. Stop the server before copying it.
- Use `--temporary` for a separate disposable directory. Stop with Ctrl+C or SIGTERM to erase that directory, including its account and signing keys. After a crash, verify the process has exited and manually remove only the exact temporary directory printed by that run. Other participants may keep copies.
- The standalone tarball includes the compiled SuperChat component. The ordinary library tarball remains independent. Distribution and production use need the [pilot approvals](https://github.com/mieweb/matrix-chat-server/issues/28).

## Reproduce the browser exercise

With the same UI checkout and Playwright Chromium installed, run `sh browser/check.sh`. The script installs the tarball into an empty directory with an empty offline npm cache and runs two browser profiles with external page requests blocked. Set `MATRIX_CHAT_EVIDENCE` to a directory to save screenshots.
