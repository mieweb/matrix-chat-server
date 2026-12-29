# Pair two SuperChat installations

Use two trusted computers on the same private IPv4 network. Each needs the [installed launcher](launcher.md), a persistent profile, a working clock and a different installation identity. Use synthetic messages. Each owner keeps a copy of the shared room and its history in SQLite.

## Start on each computer

The examples assume the installed binary is on your path. Substitute the private address assigned to that computer. Allow inbound TCP on the selected interface and port from the other computer only. The default peer port is 8788.

```sh
matrix-chat --anon --peer-only --address 192.168.1.5
```

Use a different address on the second computer, for example `192.168.1.6`. The SuperChat web page and administrative commands stay on loopback. The HTTPS listener accepts Matrix peer traffic after approval. Choose `--lan` instead if you also want to host browser guests. Pairing works offline without a browser guest, public DNS or a central server.

The launcher can generate a self-signed certificate using OpenSSL. For a custom certificate, provide `--tls-cert host.crt --tls-key host.key`. Pairing requires a current self-signed leaf with the selected IP address in its subject alternative names. Maintain that certificate and key with your profile. Never copy the private key to the other computer.

Choose a name in SuperChat on each computer. Open a second terminal on each and run `matrix-chat join`. Enter its code under **Room members → Connect terminal** in that computer's browser. Use the same `--data-dir` for every command if you selected a custom location.

## Pair by pasting two codes

1. On A, run `matrix-chat pair`. Send the offer privately to B. It reserves a new, empty room. Existing device-only rooms stay private.
2. On B, run `matrix-chat connect`. Paste the offer when prompted. Return the answer code to A.
3. On A, run `matrix-chat accept`. Paste the answer. Pasting either code starts no connection.
4. Compare the **entire matching fingerprint** by voice or in person. Check the peer endpoint and participant on each screen. The two individual peer fingerprints will differ. Run `matrix-chat decline` on both computers if anything is unexpected. Pending offers expire after five minutes or when the launcher exits.
5. Run `matrix-chat approve` on B and then A. Supply the matching fingerprint on each computer. Both owners are authorizing that exact installation, address, certificate and participant for this room.
6. Run `matrix-chat status` on both computers. When each says `linked`, reload SuperChat and choose the new shared room. The status records membership. It does not indicate whether the other person is currently online.

Keep paste codes out of shell history, logs and screenshots. They contain the chosen display label, Matrix identity, address and public pins. They contain no private key, password or reusable account token. Membership requires the signed Matrix invitation and join exchange.

## Test an interruption

1. In the shared room, ask a question on A. On B reply twice. Verify the replies appear on A.
2. Run `matrix-chat pause` on B. Edit the question on A. Reply on B while the old question is still visible. Both sides continue to use their local stores. Use `matrix-chat status` to inspect the delivery backlog.
3. Run `matrix-chat resume` on B. Run `matrix-chat retry` on A to request immediate delivery and history repair. Reload if needed. Replies to the old wording need review. A new reply to the revised question stays current.
4. As B, reconfirm one reply and then the remaining replies together. Check both histories, the author and the original timestamps. Restart both launchers with the same settings and verify the decisions persist.

## Recovery and removal

- A changed listener address or a replacement certificate requires a fresh exchange. Use the same profiles and participants. The original host runs `pair` and the other owner runs `connect`. Compare the new fingerprint and approve on both computers. Their original Matrix identities and room ID are retained.
- A `blocked` status calls for checking the network, clocks, certificate validity and peer status. Retry after correcting the problem. The native queue preserves transaction IDs. The joining server reuses a signed join after a lost acknowledgement. History repair can restore missing events even when both queues are empty. If a removal is stuck behind another transaction, follow [the interrupted join recovery notes](dynamic-membership.md#when-a-join-response-is-lost). Preserve both stores and the ordered queue.
- To withdraw membership, the original host can run `matrix-chat remove`. If a peer is offline, let both sides reconnect and verify removal and delivery before disconnecting. A remote member who already received data may retain an independent copy.
- `matrix-chat disconnect` revokes trust locally and stops further exchange with that server. Perform it on both computers to retire both pins. It cannot erase history from the other computer. This pilot supports one current peer and one shared room per profile. A revoked peer's server name cannot be paired again in that profile. This prevents queued data from an earlier relationship from reaching a new room. Use `pause` for a temporary interruption.

## Protocol and verification

The signed, expiring offer and challenge-bound answer use the launcher extension `org.mieweb.matrix-chat.pair/1`. Their common fingerprint covers the entire exchange. Each owner confirms the pair before enabling the peer. The transport pins a literal private IP address, certificate and Matrix signing identity. The same host can still serve local rooms with `m.federate: false`.

Chat, edits, invitations, joins and delivery use [native Matrix federation](native-federation.md). SuperChat's [revision context and reconfirmation events](superchat-events.md) travel through that signed room history. General-purpose Matrix clients do not need to implement the pairing extension. Server discovery and arbitrary internet federation are outside this pilot.

Run `npm run build && node --test test/launcher-pair.test.mjs` with Node 24 and OpenSSL 3. These tests run independent profiles, SQLite databases and HTTPS listeners on loopback. They do not establish interoperability across physical devices. The [Synapse comparison](native-federation.md#optional-synapse-interoperability-test) exercises the protocol separately.
