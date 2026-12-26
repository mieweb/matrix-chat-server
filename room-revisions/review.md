# Independent review of native room revisions

**Recheck passed.** I found two issues in the initial working tree above `65d9983`. Both were fixed and the original cases passed on the revised build.

1. **A redaction racing a confirmation could stall subsequent messages.** I withheld a valid confirmation on one host while the creator on the other host redacted the reply, the edit, or the original question. All three cases initially rejected the confirmation and the following message with HTTP 403. On recheck both events returned 200 in all three cases. The hosts agreed on the visible conversation. The erased reply was absent, withdrawing the edit restored the original wording, and removing the premise left the surviving reply with unknown context. None of the erased evidence counted as approval.
2. **A retired recipient could still receive a push.** I retired the account after a notice was queued while leaving the host’s activity callback permissive. The initial run delivered one notification. Repeating it after the durable account check delivered zero.

The targeted Node test run covered room events, signing, federation, the outbox, notifications, revision projection, room permissions and sync. It passed 50 checks with two database-dependent checks skipped. The independent race probes used two in-memory hosts, their client APIs and signed Matrix transactions. This review did not run Docker, deploy services or test dynamic room membership, backfill, unrestricted federation or production readiness.
