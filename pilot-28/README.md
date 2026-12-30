# Matrix pilot review · 30 December 2026

[Issue #28](https://github.com/mieweb/matrix-chat-server/issues/28) holds the decisions and approvals. This snapshot records engineering evidence. It covers fictional data and isolated test environments. No package was published and no hosted service, user data or production configuration was changed.

| What was exercised | Revision | Evidence |
| --- | --- | --- |
| Three directly federated TypeScript servers | [Merged server f0edf48](https://github.com/mieweb/matrix-chat-server/tree/f0edf483cffdb08367844cf8969983ee1133b962) | [Seven sample histories](native-three.txt), partitions, delayed edits, reconfirmations, missing history, conflicting departures, rejoin and removal |
| Membership, identity, signatures, network controls and notifications | Same merged server | [Engineering review and 122 targeted tests](security.md) |
| Interoperability with Synapse | Same merged server | [Isolated CI exercise](https://github.com/mieweb/matrix-chat-server/actions/runs/52694211616/job/163077995597) with bidirectional signed requests, edits, reconfirmation, redaction and six conflict comparisons |
| Backup, restore and rollback | [Older writer 3f4613b](https://github.com/mieweb/matrix-chat-server/tree/3f4613b7c9cf70c56530b32008e1c5ab8eccf3e2) and merged server | [Replay instructions, scripts and transcript](rollback/proof.md) for SQLite, MIE ChimeraDB and MongoDB |
| Private launcher and database regression | [Package change 3153a30](https://github.com/mieweb/matrix-chat-server/commit/3153a30a8641265825fbde07ee392c9975e63d49) with [UI 20bf36e](https://github.com/mieweb/ui/tree/20bf36ed22abf67d224ba0e071805d79fe25aa0e) | [57 installed launcher checks](launcher.txt), [240 database suite tests and 3 packed Fastify cases](databases.txt), [isolated npx start](npx.txt). Zero skips. Suites overlap. |

[Compatibility limits](https://github.com/mieweb/matrix-chat-server/blob/f0edf483cffdb08367844cf8969983ee1133b962/docs/compatibility.md#embedded-server-release-limits) include text-only server messages, no end-to-end encryption and no automatic erasure. The three-host exercise used separate keys on one machine. Synapse was a test peer only. The earlier public preview has its own release record in #28.

## Proposed lab policy

These are the limits submitted for owner review. The [public lab](https://github.com/mieweb/matrix-chat-server/blob/f0edf483cffdb08367844cf8969983ee1133b962/examples/public-lab/README.md) lets anyone with the workspace URL see its scenarios and choose a role. Treat every link as public.

| Question | Proposed scope |
| --- | --- |
| Who can federate? | Only the pinned HTTPS peers on the guest’s loopback interface. Hono uses `hono.native.test:19441` with SQLite, Fastify uses `fastify.native.test:19442` with MIE ChimeraDB, and Meteor uses `meteor.native.test:19443` with MongoDB. Public web URLs confer no peer authority. |
| What can leave a server? | Fictional messages, earlier versions, replies, confirmation decisions, synthetic identities, membership, event references and timestamps for the shared room. No real conversations, credentials, personal or clinical data. Keep local rooms local. |
| When is history visible? | Require invitation and joined membership for dynamic rooms. An invitation exposes creation and invitation state only. A successful join can copy the full earlier timeline, including edits. Keep sample rooms on their fixed roster. A removed server can retain earlier copies. |
| Who receives notifications? | Keep edit signals and review state inside the exercise. Send no external push. The test suite uses an in-process delivery hook with synthetic recipients. |
| How long do copies persist? | A workspace link expires after 24 hours. Servers, exports, caches and backups can retain copies until their operators remove them. Require an explicit retention and deletion agreement for every destination before real use. |

The [membership tests](https://github.com/mieweb/matrix-chat-server/blob/f0edf483cffdb08367844cf8969983ee1133b962/test/federation-membership.test.mjs#L22-L63) reject an unknown peer, deny history before joining and check for disclosure in invite state. [Local-only and fixed rooms](https://github.com/mieweb/matrix-chat-server/blob/f0edf483cffdb08367844cf8969983ee1133b962/test/federation-membership.test.mjs#L117-L148) reject federation changes. An uninvited peer cannot join by using another account. The [launcher’s opt-in LAN pairing](https://github.com/mieweb/matrix-chat-server/blob/f0edf483cffdb08367844cf8969983ee1133b962/docs/launcher-pairing.md) does not add peers to this lab.

## Package review

The source repository is [mieweb/matrix-chat-server](https://github.com/mieweb/matrix-chat-server). The [embedded server](https://github.com/mieweb/matrix-chat-server/blob/3153a30a8641265825fbde07ee392c9975e63d49/package.json) uses `@mieweb/matrix-chat-server`. The [private launcher](https://github.com/mieweb/matrix-chat-server/blob/3153a30a8641265825fbde07ee392c9975e63d49/browser/pack.mjs) uses `mxchat`. Both manifests specify version `0.1.0-alpha.0`, `private: true` and `UNLICENSED`. These names identify the artifacts tested. Registry ownership and publication rights remain unverified.

The [UI license](https://github.com/mieweb/ui/blob/20bf36ed22abf67d224ba0e071805d79fe25aa0e/LICENSE) and the [earlier server license](https://github.com/mieweb/ui/blob/20bf36ed22abf67d224ba0e071805d79fe25aa0e/packages/superchat-server/LICENSE) match byte for byte. They name Medical Informatics Engineering, LLC and contain attribution, non-commercial use, redistribution, source availability and commercial permission clauses. The [baseline](https://github.com/mieweb/matrix-chat-server/blob/f0edf483cffdb08367844cf8969983ee1133b962/docs/compatibility.md#reference-behavior) describes the earlier server as a reference. Its absence from runtime dependencies cannot establish permission to reuse code. The launcher embeds SuperChat directly.

The previous local candidate lacked the full Tailwind notice. The corrected private build contains the UI terms, the Vite browser dependency report, the license for the separately copied Tailwind stylesheet and license files for all three bundled OIDC dependencies. [The installed-package test](https://github.com/mieweb/matrix-chat-server/blob/3153a30a8641265825fbde07ee392c9975e63d49/browser/verify-notices.mjs) checks those files and the private flag. Supersede the earlier archive for testing. No archive is attached here.

**Before any distribution**, identify the publishing team, confirm control of both registry names and obtain written rights-holder decisions for the server, earlier source and bundled UI. Apply approved license files and metadata to each package, verify attribution and source obligations, review the precise release commit and archive, and rerun the installation and rollback checks. Require an explicit publication decision in #28. Production rollout has a separate approval.

## Reproduce the private build

The tested archive had SHA-256 `58271ec10583aa362569da151461b569612ae451d416174ed63cef4dceb14464`. The embedded git revision is `3153a30a8641265825fbde07ee392c9975e63d49`. Check out that revision with Node 24.18.0, npm 11.16.0 and a built UI checkout at the revision above. The database runs require Docker. The [native three-host test](https://github.com/mieweb/matrix-chat-server/blob/f0edf483cffdb08367844cf8969983ee1133b962/test/native-three.mjs) also requires Meteor.

```sh
export MIEWEB_UI_PATH=/absolute/path/to/ui
export SUPERCHAT_SAMPLES="$MIEWEB_UI_PATH/examples/superchat-lab/samples.mjs"
npm ci
npm run typecheck
sh test/with-document-dbs.sh
sh test/with-document-dbs.sh --native-three
sh browser/check.sh
```

For the [npx smoke test](smoke-mxchat.mjs), use the sibling evidence worktree from the [rollback instructions](rollback/proof.md#repeat-locally) and a local copy of the Node image. The container can only reach its own loopback registry. It serves the archive from disk, starts with an empty npm cache and temporary home directory, and discards both on exit. It checks browser launch, SQLite creation, SuperChat assets and a new anonymous Matrix session.

```sh
docker run --rm --pull=never --network none --user node \
  -v "$PWD/../matrix-evidence/pilot-28/smoke-mxchat.mjs:/tmp/smoke.mjs:ro" \
  -v "$PWD/mxchat-0.1.0-alpha.0.tgz:/tmp/mxchat.tgz:ro" \
  node:24-bookworm node /tmp/smoke.mjs /tmp/mxchat.tgz
```

## Remaining decisions and tests

- [#28](https://github.com/mieweb/matrix-chat-server/issues/28) remains the owner record for package rights, review assignments, the lab policy, senior security approval and separate release decisions.
- [#27](https://github.com/mieweb/matrix-chat-server/issues/27) tracks independent physical devices, identity-provider validation and the reviewer demonstration.
- [#41](https://github.com/mieweb/matrix-chat-server/issues/41) records the reproduced removal gap. A peer missing an earlier event can keep showing a stale room after removal. The reproduction showed no successful new history read from the owner.
- [#42](https://github.com/mieweb/matrix-chat-server/issues/42) tracks staging activation, recovery from off-host backups, deployed network controls and recovery after key loss.
