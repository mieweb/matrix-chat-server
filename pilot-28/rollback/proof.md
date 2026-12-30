# [Issue #28](https://github.com/mieweb/matrix-chat-server/issues/28) · Local backup, restore and rollback rehearsal

**Passed on 2026-12-30 UTC.** The old build resumed a conversation from its own backup. The current build restored both legacy and per-event workspaces. Every existing event ID, original message, edit and reconfirmation survived. See the [recorded run](validated.log) and the [event storage upgrade procedure](https://github.com/mieweb/matrix-chat-server/blob/f0edf483cffdb08367844cf8969983ee1133b962/examples/public-lab/deploy/README.md#event-storage-upgrades).

The rehearsal ran two TypeScript builds sequentially against synthetic data on SQLite (WAL, FULL), MIE ChimeraDB 0.1.0-11.8 and MongoDB 8. Each phase checked all six directions between three HTTPS peers, matching ordered histories, matching revision states and zero pending federation sends. The peers communicated directly without Synapse.

| Phase | Evidence on each store |
| --- | --- |
| Seed with [#24](https://github.com/mieweb/matrix-chat-server/pull/24) at `3f4613b` | Alice edited “Coffee at ten?” to “Coffee at eleven?” after Sam answered “Yes.” Riley replied to the edited version and remained current. Sam reconfirmed. Snapshot A contained 4 rows per store and 15 timeline events, including room state. |
| Upgrade to [#39](https://github.com/mieweb/matrix-chat-server/pull/39) at `f0edf48` | The original workspace stayed in legacy format. A new per-event workspace had 14 events with Sam’s reply awaiting review. Mixed snapshot B had 22 rows per store. |
| Roll back to #24 on a fresh clone of A | Existing sessions read all 15 events, including the original wording and reconfirmation. A new message became event 16 on all peers. The older writer never opened B. |
| Restore B with #39 | Both workspaces retained their original histories and review states. Sam’s existing session reconfirmed the pending reply. All three peers saw event 15. |
| Convert an isolated clone of A with #39 | Offline migration succeeded once per store and a second call made no change. All 15 original IDs and their reconfirmation survived. |

## What the checks establish

Before every snapshot the synthetic task completed, federation drained and listeners closed. SQLite used its backup API and quick check. Document stores copied each key, version and value through acknowledged inserts into empty collections. SHA-256 comparisons checked the complete sorted records. The driver restored the TLS and signing files separately and verified signing identities against an independent copy of the enrollment pins. The restore verifier rejected an incorrect signer before traffic. The current adapter recovered each workspace and checked saved room event IDs before opening its listener.

The original ordered event IDs produced SHA-256 prefix `1938834a0ae526f8` before and after upgrade, rollback, restore and conversion. The pending workspace produced `1f9fdc2200d7a1f2` before and after restore. The driver compares the complete IDs. Prefixes change with each fresh run. Seven additional repository tests passed with zero skips, covering all three storage engines and separate negative identity and recovery cases.

## Repeat locally

Use a full source checkout containing both commits, Node 24.18.0, OpenSSL and the candidate’s locked development dependencies. Use a local Docker engine with `mongo:8` and `ghcr.io/mieweb/chimeradb:0.1.0-11.8` already installed. The log lists the exact image IDs used. From the repository root, create the sibling evidence worktree once.

```sh
git fetch origin assets/verification
git worktree add --detach ../matrix-evidence origin/assets/verification
```

From the same repository root, run the rehearsal.

```sh
sh ../matrix-evidence/pilot-28/rollback/rollback.sh
```

The [runner](rollback.sh) archives both commits into temporary directories. It uses the same installed compiler and dependencies for both builds. It runs the [rehearsal](rollback.mjs) inside the candidate’s disposable database harness with image pulls disabled. It fails if either command it replaces is missing or duplicated, or if the driver skips the final rollback checks. It also runs `test/recovery.test.mjs`, `test/federation-recovery.test.mjs` and `test/federation-restore.test.mjs`. It removes temporary stores and key material on exit.

Confirm the command exits successfully, the log contains `PASS all three adapters` and the two test summaries show four and three passes respectively, with zero skips and failures.

## Limits

This is local package and storage evidence. The lab’s TLS configuration and listener surrounded three package instances. Snapshot collections shared disposable database instances. Framework apps, browser workflows, guest activation, systemd rollback, off-host backup media and reconciliation of divergent writes remain outside this test. No live data or deployment was touched.
