# Signing events in shared rooms

The native pilot uses [Matrix room version 11](https://spec.matrix.org/v1.20/rooms/v11/) for explicitly provisioned shared rooms. This version has a server-qualified room ID and a documented event format that the test peer also implements. Existing local version 12 rooms keep their original IDs and local-only policy.

Each persistent room event carries its sender, room, origin timestamp, predecessors, authorization references and depth. A valid signature on the HTTPS transaction authenticates the transport peer. The receiver also verifies each event against the pinned key of its sender’s server. The fixed-room pilot only accepts events sent directly by their originating server.

## Reproducing an event ID

The [Matrix signing rules](https://spec.matrix.org/v1.20/server-server-api/#signing-events) use two representations of the same event.

1. Remove `unsigned`, `signatures` and `hashes` from the complete event. Hash its canonical JSON with SHA-256. Store the unpadded base64 value in `hashes.sha256`.
2. Apply [version 11 redaction](https://spec.matrix.org/v1.20/rooms/v11/#redactions). Retain the content hash. Remove signatures and unsigned data. Sign this canonical JSON with Ed25519. Its SHA-256 digest, in unpadded URL-safe base64 prefixed by `$`, is the event ID.
3. Verify the sender signature and independently recompute the content hash. For a provisioned invite, the host can also verify a second server’s countersignature against that server’s pin. Discard unverified signatures and peer-supplied unsigned annotations. Check room membership, authorization references and predecessors before applying the event.

For messages and `org.mieweb.superchat.reconfirm`, the redacted content is empty. The signed hash still covers the text, reply IDs and precise revisions the author accepted. Changing any of these invalidates verification. Adding a countersignature leaves the event ID unchanged. The client receives this derived ID along with the original timestamp.

Incoming transactions require complete events and matching content hashes. During [history repair](native-federation.md#recover-missing-history), an erased message or reconfirmation may arrive with empty content. Its signed reference and original hash must still verify, and the same commit must establish an authorized redaction. This preserves predecessor links without restoring deleted text or granting consent. Sending a new, authorized `m.room.redaction` event uses a separate path. Its target lives in `content.redacts`.

## Independent test vectors

The [vector tests](../test/pdu.test.mjs) include inputs and expected IDs for eight event types. Synapse 1.167.1 generated the expected results with `RoomVersions.V11`, `add_hashes_and_signatures` and `make_event_from_dict`, using a public test seed of bytes 0 through 31. The Unicode message fixture also includes the expected signature and content hash. The inputs isolate event encoding and do not represent an authorized history.

Run `npm run build` and `node --test test/pdu.test.mjs` with Node 24. The tests need no Synapse installation.
