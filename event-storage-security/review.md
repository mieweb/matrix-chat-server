# Independent review of the native Matrix pilot

I reviewed commit `9ecb078a005a9034ee335d6283d8e79255916003` from a clean Git archive. I did not author the code under review. I used Node 24.18.0, npm 11.16.0 and Docker Engine 29.8.2. All checks used disposable local environments.

## Results

- The full suite passed 161 tests with zero skips. The three packed Fastify and MIE ChimeraDB tests passed both independently and at the end of the suite. The repeated run counts as the same three cases.
- SQLite, MongoDB and MIE ChimeraDB each recovered a killed edit writer and retained both concurrent replies. A cold scan read the room index without fetching event rows and counted a delivery once during handoff to the outbox.
- The packed pair preserved the edit, single and bulk reconfirmations and reply context across a partition. Repair recovered a missing edit, notice and subscribed push once after a stale restore.
- The isolated Synapse comparison passed bidirectional signed requests, device delivery, room messages, edits, confirmations and redactions. The peers agreed on all six membership conflict scenarios.
- The network policy, TLS, authenticated quota, negative identity and offline SQLite restore tests passed. These results cover the configured pilot. Deployment-wide quotas, partner authorization, firewall policy and production key custody still require operational review.

## Finding to address

A separate in-memory check found that `federation.pending()` could finalize an interrupted journal after a failed identity check. Interrupt the first event write after publishing the journal. Reopen the store with `rooms: true`, `requireExistingIdentity: true` and no stored signing binding. On this commit, `ready()` rejected the missing binding, yet `pending()` returned zero and removed the journal. Require identity readiness before a strict-mode queue scan and verify that a refusal leaves the journal intact. The lab startup checks its identity before starting recovery.

## Reproduction

Run in Bash from the server checkout with the sample library in a sibling UI checkout.

```sh
set -euo pipefail
export SUPERCHAT_SAMPLES="$(cd ../ui && pwd)/examples/superchat-lab/samples.mjs"
work=$(mktemp -d)
git archive 9ecb078a005a9034ee335d6283d8e79255916003 | tar -x -C "$work"
cd "$work"
npm ci
npm run build
sh test/with-document-dbs.sh --native
bash test/interop/synapse.sh
sh test/with-document-dbs.sh
```

The commands reproduce the repository suites. The interrupted-journal check above was an additional review probe.

## Recheck on the corrected commit

**Resolved in `bb90e9ce64dca96894cdb5383a3b9d49a55be185`.** I repeated the independent probe from a new clean archive. I interrupted the first event write after the journal was committed. I then tried recovery with a missing binding and again with a mismatched binding. In both cases strict mode rejected readiness, queue inspection, invitation listing, notification delivery, sync, joined-room listing and room creation. The storage wrapper saw zero writes and the journal remained byte-for-byte unchanged. With the approved identity restored, the queue scan completed recovery and exactly one room was present.

The three focused restore tests passed. The SQLite drill also verified the redaction, the revoked session and the single pending notification. The full run again passed 161 tests with zero skips. All three packed Fastify and ChimeraDB cases passed independently and on repeat. The isolated Synapse comparison passed in both directions, including the six membership conflict scenarios. No remaining blocker was found in this review’s scope.

To reproduce, use the commands above with `git archive bb90e9ce64dca96894cdb5383a3b9d49a55be185` and run the focused checks after the build.

```sh
node --test test/federation-recovery.test.mjs test/federation-restore.test.mjs
```

## Fastify lab follow-up at `8ff617a8c96815363a2071c67845d52787bcc59c`

I reviewed the four-file change from `bb90e9c`. It affects the public lab, its tests and the deployment notes. The package implementation is unchanged. One Fastify collection wrapper serializes inserts and updates while leaving reads independent. It preserves the version checks, reports a failed write to its caller and lets the next write run. After an uncertain room creation, the coordinator checks the creator’s authorized room list in the dedicated exercise namespace. The test confirms that an invalid session cannot trigger recovery and that a valid retry reuses the committed room.

I repeated the clean archive commands above at this revision. All 163 suite tests passed with zero skips. All three packed cases passed independently and on repeat. The isolated Synapse comparison passed in both directions and matched all six membership conflict scenarios. In another clean archive I also ran `sh test/with-document-dbs.sh --native-three` with Meteor and the same sample module. The three-host exercise passed, including all seven scenarios, restart, partition and history repair, and the separate membership exercise.

An additional disposable ChimeraDB check ran 24 concurrent callers through the lab wrapper. All 120 writes and their reads agreed. Exactly one of 24 updates competing for the same version succeeded. The first setup omitted the MongoDB wire-protocol initialization setting and failed its readiness check. I corrected the setup to match the repository harness before running these assertions.

No release blocker found for the existing single Fastify lab process. The write sequence and membership guard are process-local. This review does not establish multi-process room creation deduplication, production capacity or live deployment status.
