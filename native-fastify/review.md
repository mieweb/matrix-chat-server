# Independent review of the native Fastify pilot, issue 17

I reviewed the uncommitted work on `feat/native-fastify-federation` above `5f9cad4`. These results describe the initial snapshot, before follow-up changes. The scope covers explicitly paired peers and one permitted to-device event per transaction. It does not cover federated room history or production readiness.

## Findings for recheck

1. **Device acknowledgement can discard unseen events.** In a synthetic two-device test, reusing device B’s sync cursor on device A returned 200 and silently removed A’s unseen pending message. Global receipt positions also reveal unrelated activity. Require an acknowledgement tied to the receiving device and its issued batch.
2. **Retired targets can block a sender’s queue.** After permanent retirement, retrying an already accepted transaction returned HTTP 401. Other inactive devices receive an indistinguishable 200 no-op. A permissive host callback also exposed a retired profile. Respect permanent retirement without reporting internal target status to a peer. Keep storage failures distinct.
3. **Standalone requests can bypass signing identity readiness.** With a changed signing key and the same store, readiness failed but a direct Fetch device send returned 200. Fastify guards plugin startup. Guard standalone device operations too.
4. **Recheck stored event types on delivery.** The initial implementation checked the type at enqueue only. A changed allowlist must prevent transmission of disallowed queued data after restart. Keep the transaction pending for explicit operator action.
5. **Validate the signed representation before enqueue.** Reject unsupported content before it can occupy the head of a FIFO queue.

## Evidence and limits

- Built a separate temporary copy with Node 24.18.0. The signing, outbox, identity, room, sync and Hono suites passed 31 checks, including all 10 signing and queue checks. Two database cases were skipped.
- Extracted an offline npm tarball and used a module resolution guard allowing only built-ins and native files from that package, excluding the application-service entry. The default configuration returned 404 for federation and key routes. An explicitly configured server published a signed key without loading Synapse, an application service or an external dependency.
- The queue keeps stable transaction IDs across retries, serializes each destination and checks lease ownership before accepting an acknowledgement. Dedupe history is bounded. The inbox cap is shared by all origins and counts undeliverable targets. Define operator handling for exhausted capacity and a failure at the queue head.
- The pilot uses explicit HTTPS origins and provisioned identity pins. Inbound TLS termination belongs to the host. Optional Synapse interoperability runs separately. No Docker, live database, external network or deployment tests were performed in this review.

## Independent recheck

**All five findings were addressed in the revised working tree.** I rebuilt a fresh copy under Node 24.18.0. All 17 tests in `test/federation*.test.mjs` passed without skips. The wider run including identity, rooms, sync and Hono passed 38 tests with only the two database cases skipped.

- I repeated the original two-device scenario separately. A foreign cursor now returned 400, and the correct device still received its unseen event. Acknowledgement uses a random cursor checked against the active user and device. Retried acknowledgements are idempotent.
- After permanent retirement, retrying an accepted signed transaction returned 200 and the profile request returned 403, even with a permissive host callback. The previously accepted delivery can no longer stall that peer's queue.
- A changed signing identity caused direct Fetch device enqueue and sync to fail closed with 500. The test suite also verified that no item was left to flush after the rejected enqueue.
- The delivery callback checks the current allowlist before network I/O. Invalid canonical content is rejected before the outbox accepts it. Origin-wide deduplication prevents a retry from changing destinations. Each destination retains its own FIFO head and lease.

I found no remaining blocker for the narrow opt-in pilot in this change. The receipt and outbox limits remain pilot constraints. This local recheck does not certify a live ChimeraDB pair, independent Synapse interoperability, federated rooms, key rotation or production use.
