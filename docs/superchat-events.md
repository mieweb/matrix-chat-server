# SuperChat review events

This pilot adds two proposed extensions to unencrypted Matrix rooms. Ordinary clients can still read the messages. Only clients that understand the extensions can report which wording a participant reviewed. A confirmation records that a reply still applies. It does not imply that the reply expressed agreement.

## Capture what the author saw

When the author starts a draft, call `contextFor(messages, replyToId)` with the visible panel snapshot. Save that array with the draft, including while offline. Send it unchanged when the device reconnects. Here Sam saw the original coffee question.

```json
{
  "msgtype": "m.text",
  "body": "Absolutely!",
  "m.relates_to": { "rel_type": "m.thread", "event_id": "$coffee" },
  "org.mieweb.superchat.context": [{ "event_id": "$coffee", "revision_id": "$coffee" }]
}
```

Each entry identifies one original event and the particular revision visible to the author. The original is its own first revision. A later revision uses the event ID of its valid `m.replace`. The list runs from the thread root to the direct parent, with no duplicates. For a reply to a reply, include both the root and that parent. A client editing a reply should capture its context again when editing starts and include it in `m.new_content`.

An explicit `m.thread` determines the root. An `m.in_reply_to` link identifies a direct parent unless it is only a thread fallback. A sequential chat can provide the same extension without a Matrix reply link. The last entry then identifies the parent. Send an empty array to start a new topic. An ordinary unlinked message after a root is provisionally grouped under that root with **Context unknown**. Separate unrelated topics explicitly. The pilot cannot infer topic boundaries from plain text.

Starting a thread on an earlier answer leaves that answer’s review status intact. If a redaction removes a possible premise, unlinked answers keep **Context unknown** until their context can be established. An explicit new topic starts a fresh sequence.

## Reconfirm one or more replies

After reviewing the exact displayed versions, send a single event of type `org.mieweb.superchat.reconfirm`. Generate its content with `reconfirmationFor(messages, replyIds)` from that same snapshot. This example binds Sam’s unchanged reply to the revised question.

```json
{
  "replies": [
    {
      "event_id": "$sam",
      "revision_id": "$sam",
      "context": [{ "event_id": "$coffee", "revision_id": "$changedQuestion" }]
    }
  ]
}
```

Use the authenticated sender and `validReconfirmation(roomId, events, sender, content)` before accepting the batch. Every reply must belong to that sender in this room. The reply version and every reviewed revision must match exactly. Reject an empty, duplicate, malformed, foreign or stale batch. A second edit to the question or the reply invalidates the corresponding confirmation. On replay, each previously accepted item is checked independently so an unrelated change cannot revoke a valid review of another reply.

The pilot accepts request bodies up to 64 KiB. Archive replay measures each expanded action, including Matrix revision references, before creating a room. If one action exceeds the limit, the entire import is rejected to keep bulk confirmations atomic.

## Project a room safely

Give `projectTimeline(roomId, events)` only authorized history. Include original messages, available replacements, confirmations and redactions. Merge pages and sync updates by event ID and recompute when visibility changes. A newer edit cannot be discovered from an older page alone. Avoid showing a partial timeline as a complete review. Never merge prior text back into a redacted event.

The projection follows [Matrix v1.20 event replacements](https://spec.matrix.org/v1.20/client-server-api/#event-replacements). A same-room, same-sender message may replace an original message. State events and replacements of replacements are excluded. The current text comes from the newest valid replacement by server timestamp, breaking ties by greatest event ID. The original relationship remains in effect. Redacting an edit removes that version. Redacting the original hides its entire history.

Panel rows keep the original ISO send time in `time`, the latest edit time in `editedAt` and earlier text in `revisions`. Use `metadata.review` for badges and actions. Timestamps, delivery order and read receipts cannot prove that somebody saw a revision.

| Value             | Meaning                                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------------------------- |
| `current`         | A root or a reply whose captured context matches the visible wording.                                       |
| `needs_review`    | The author saw an identifiable earlier version. Show **Needs review**.                                      |
| `context_unknown` | Evidence is missing, malformed, redacted or unavailable. Show **Context unknown**. Keep the reply readable. |
| `reconfirmed`     | The reply author explicitly reviewed the current versions. Show the confirmation time.                      |

`metadata.context` carries the supplied pairs. `metadata.reviewedContext` contains the current versions required for review. An empty review list on an unknown reply means its ancestry cannot be resolved. Disable confirmation until the necessary authorized events are available.

After a validated edit, `affectedAuthors(roomId, events, editId)` returns distinct affected author IDs, excluding the editor. Intersect them with current permissions and subscriptions before delivery. Deduplicate by room, edit event and recipient across retries. Keep the queue and notifications private. Only the reply and review evidence belong in the room.

## Review across servers

In [shared version 11 rooms](native-federation.md#share-a-room-between-two-applications), both hosts keep the original, its replacements and the reply author's signed confirmations. The receiving host checks the confirmation against the events in its predecessor history. A confirmation can be valid for what Sam saw while disconnected and still be stale when both sides reconnect. Recompute every visible badge against the merged history before showing consent. A concurrent redaction can make a previous confirmation unverifiable. Keep the event in the graph so later messages can arrive, and never restore deleted wording to validate it.

Standard Matrix clients can send text and replies without either SuperChat extension. Show an unrecorded reply context as **Context unknown**. An ordinary recipient can read the original messages and replacements but needs SuperChat-aware rendering to show review status and actions.

## Deliver private notifications

Each server queues notices only for its own affected authors. An affected author sees a private `org.mieweb.superchat.review` event in the account data of a sync response. The room timeline contains no private delivery information. Deduplicate between full syncs by edit ID.

Optionally supply `push.subscribed(userId, roomId)` and `push.deliver(notice)`. The subscriber lookup must be read-only because a conflicting write can repeat it. Call `await chat.deliverPending()` from the host's scheduled worker. A drain attempts at most 50 queued recipients. Access and subscription are checked again before sending. A failed attempt is reclaimable after 30 seconds. A crash after delivery can lose the acknowledgement, so the receiver must deduplicate by `notice.deliveryId`. The test sink demonstrates this contract. Device push providers remain host integrations.
