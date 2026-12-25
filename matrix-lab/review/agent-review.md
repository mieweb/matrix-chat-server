# Independent technical review of the local SuperChat pilot

I reviewed [8fe71f8](https://github.com/mieweb/matrix-chat-server/tree/8fe71f864e9c9a661aaa2368f65bb830d0e1886c), covering PRs #2–10 and #12–15, against [issue #1](https://github.com/mieweb/matrix-chat-server/issues/1). This is a delegated technical assessment. The project owner retains final merge and release approval.

## Acceptance decisions

| Section | Decision | Evidence |
| --- | --- | --- |
| 1. Repository and terms | Owner decision pending | The target is `mieweb/matrix-chat-server`, package `@mieweb/matrix-chat-server`, currently private and `UNLICENSED`. The [UI source terms](https://github.com/mieweb/ui/blob/20bf36ed22abf67d224ba0e071805d79fe25aa0e/packages/superchat-server/LICENSE) address attribution, distribution and commercial use. Confirm reuse authority and the accountable owner before release. |
| 2. Fastify | Pass | The packed example preserved health, discovery and authorized identity. Both missing and invalid credentials returned 401. The offline package test detected no attempted listener or outbound connection. |
| 3. Identity | Pass | A request claiming Alice as sender still recorded the authenticated Sam. A token from a different installation, a revoked session and a disabled account each returned 401. |
| 4. Durable chat | Pass | An additional local Fastify and SQLite check restarted the server and recreated both clients. Alice and Sam read the same IDs and timestamps for the question and answer in sync and history. Eve received 403 on history and no room in sync. The database suite also covered MongoDB and ChimeraDB. |
| 5. Independent client | Pass for demonstrated scope | Unmodified Matrix JS SDK 45.4.0 exchanged unencrypted text both ways with the Chromium panel and received missed text once after reconnect. The configured HTTPS origin works. Strict automatic discovery and Element compatibility remain outside this result. |
| 6. Revision safety | Pass | Two Chromium contexts exercised all four scenarios. Three earlier coffee replies needed review and Riley's later reply was current. The offline draft retained its original revision. One event confirmed five replies, then another edit invalidated them. Unknown context stayed visible until explicit review. The second browser retained the confirmation after reload. The run produced screenshots and a synthetic event manifest. |
| 7. Host independence | Pass | A single package was installed on all three frameworks. After Meteor stopped and its listener rejected connections, Fastify with ChimeraDB and Hono with SQLite each reloaded an existing event and created, read and listed a second room. Hosting notes cover durable storage, polling limits and delivery scheduling. |
| 8. Federation | Pending integration | The local package does not federate. Prove native signed exchange, isolation and reconnection on separate homeservers. The private bridge cannot establish that result. |
| 9. Release | Owner decision pending | Recovery checks passed with a synthetic host-owned signer on all stores. Production key custody, an operational rollback rehearsal, distribution approval and final sign-off remain open. |

## Reproduction

I used a clean source archive of the pinned server commit, Node 24.18.0, OpenSSL, Chromium, Docker, Meteor and the built [UI checkout at 20bf36e](https://github.com/mieweb/ui/tree/20bf36ed22abf67d224ba0e071805d79fe25aa0e). Set `MIEWEB_UI_PATH` to that checkout.

```sh
export SUPERCHAT_SAMPLES="$MIEWEB_UI_PATH/examples/superchat-lab/samples.mjs"
npm ci && npm run build && npm run typecheck && npm test
node examples/superchat/verify.mjs /tmp/panel-proof
sh test/with-document-dbs.sh
sh test/with-document-dbs.sh --hosts
```

The first pass ran 53 checks and skipped seven database cases. The full run passed all 60 with zero skips. The independent three-host shutdown drill also passed. These are test results, separate from the issue checklist.

## Conditions for replacing the bridge

I recommend using three independent, pinned Synapse instances for the private pilot. Let Synapse own standard Matrix federation, signatures, key lookup, joins, event validation, state resolution and delivery retries. Keep SuperChat’s context and reconfirmation metadata as explicit extensions. An ordinary Matrix client can exchange text and edits without supporting those extensions.

- Use a different persistent server name, signing key, database and scoped credentials for each installation. Retain old public verification keys through rotation. Restore private keys separately from room data. Never commit credentials or put tokens in invitations.
- Limit federation over TLS to the three named peers. Use a private CA, certificate validation, restricted ingress and egress, and no external key servers. Disable public account creation, admin APIs, third-party identity requests, public discovery and URL previews. See [Synapse federation settings](https://element-hq.github.io/synapse/latest/usage/configuration/config_documentation.html#federation_domain_whitelist).
- Keep existing local rooms local. Use fresh invite-only rooms for the trial. Verify an unapproved fourth server cannot join or retrieve events. Disable the bridge during the native proof and surface failure instead of falling back to it silently.
- Bind each write to authenticated Matrix identity and membership. Preserve full MXIDs, event IDs and explicit revision references. Check history and reconnect across separate hosts. Test an offline peer during an edit and reconfirmation, deduplication and stale confirmations. Use an independent [Matrix client](https://spec.matrix.org/latest/client-server-api/) to verify standard behavior.
- Identify the host application database separately from Synapse’s room storage. These sidecars demonstrate [Matrix server interoperability](https://spec.matrix.org/latest/server-server-api/). They do not establish that the embedded TypeScript package independently implements federation.
