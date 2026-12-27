# Upgrade and restore a local pilot

Use synthetic conversations in an isolated installation. Federation, server signing
and end-to-end encryption are unavailable. There is no signing key to restore.
The host supplies accounts, access policy and push delivery. This pilot has no
production release approval. See [compatibility](compatibility.md) and the
[storage adapters](storage.md).

## Before changing versions

1. Record the running package and database versions, `serverName`, storage location
   and a recovery point. Keep the previous package and lockfile. Stop **all**
   writers, including session exchanges, revocations and `deliverPending()` workers.
   Wait for in-flight requests to finish.
2. Back up the entire installation as described below. Coordinate a matching
   snapshot of the host's stable identity mappings, retirement and revocation
   history, access policy, subscriptions and delivery deduplication records.
   Protect backups like room history and credentials. Keep secrets out of logs.
3. Rehearse the candidate against a restored copy with external delivery disabled.
   Run one version at a time. Only switch the host after the checks below pass.

## Capture a consistent backup

Preserve every key, version and value. The `/rooms` record includes all rooms,
events, transaction IDs, sync positions and review deliveries. The `/session/`
and `/account/` records include device sessions, revocation generations and
retired IDs. Keep the `/filter/` records so returning devices can reuse saved
timeline limits. A chat replay cannot restore this state.

- **SQLite** — With a fresh destination path, call
  `await backup(db, snapshotPath)` using `backup` from `node:sqlite`. Wait for
  completion before closing the connection. A live database can have committed
  changes in its WAL. Copy the finished snapshot into a new directory for each
  restore and verify `PRAGMA quick_check` returns `ok`.
- **MongoDB and MIE ChimeraDB** — Use the database operator's consistent
  snapshot and restore procedure for that engine, or copy the dedicated collection
  through the host's MongoDB driver while writes are paused. Iterate `find({})`
  and insert each unchanged `{ _id, version, data }` with acknowledged
  `insertOne` calls into a fresh, access-restricted backup collection on separate
  storage. Keep the default unique `_id` index. Restore into another empty
  collection. Verify row counts and compare every version and value by key.
  The adapter's conditional writes would renumber restored records.

## Upgrade from the pre-notice format

The local format in `ad6aa85` (PR #4) has no schema number. Its per-key
`version` is a concurrency guard. Leave it unchanged. No DDL, bulk rewrite or
backfill is needed. The new reader treats a missing `notices` array as empty.
The first edit that affects a joined reply author adds the array in the same
conditional write as the edit. Historical edits do not trigger retrospective
pushes. Keep the exact `serverName` and check headroom under the pilot's
8 MiB limit for the combined room record.

## Verify the copy and roll back safely

- [ ] Check authorized history, event IDs, timestamps and incremental sync from
      a saved cursor. Retry a send with the original device, endpoint and
      transaction ID. It must return the same event ID.
- [ ] Verify active, unexpired sessions still map to the same devices. Confirm
      retired IDs cannot log in and revoked devices remain denied.
- [ ] On a disposable copy, use a test sink for pending notices. Recheck access
      and subscriptions. Allow a prior worker's 30-second lease to expire.
      Deduplicate by `deliveryId` even across restores. Verify that a second
      drain after restart does not resend an acknowledged delivery.
- [ ] If a check fails, keep traffic and delivery paused. Preserve the failed
      state and pair the previous package with a fresh restore of its own
      snapshot. Never run the old worker against a newer queue. If writes
      occurred after the snapshot, reconcile lost messages, redactions,
      revocations, retired IDs and delivery receipts with the host before
      reopening. Invalidate uncertain sessions and force a fresh sync after
      rollback. Resume one installation and its workers only after verification.

Run the synthetic recovery drill from a clean checkout with Node 24. SQLite
always runs. To include both document adapters, supply `MATRIX_MONGO_URI` and
`MATRIX_CHIMERA_URI` through the test environment. Use only disposable test
databases where the test user can create and drop collections. Each unset
variable skips the corresponding engine.

```sh
npm ci
npm run build
node --test test/recovery.test.mjs
```

The SQLite case backs up a database in WAL mode. Each document case copies
the same records between three uniquely named collections in one test database,
verifies both copies and drops the collections afterward. All three cases load
the pre-notice format and check the restored device, retired ID, history,
transaction retry, sync and pending delivery. These tests do not exercise managed backup
services, off-host recovery or production deployments. Rehearse the operator's
procedures separately.
