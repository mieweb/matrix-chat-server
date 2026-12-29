# How two SuperChat installations trust each other

Alice and Bob each start SuperChat on a laptop. They want to share one
conversation without sending their private room histories to each other.
They can pair directly on a private network, even without internet access.

**The launchers generate the keys. Alice and Bob verify the connection.**
They compare one fingerprint over a trusted channel before approving the
connection. Both servers can read and store the shared messages.

## Who can read a message?

If Alice just wants Bob to visit her room, she can [invite his browser](launcher.md#invite-a-browser-on-your-lan).
Alice hosts the history. When her server stops, Bob loses access until it returns.

If they pair, each laptop runs its own Matrix server. The two servers create a
new invite-only room. Alice and Bob can each keep chatting while disconnected.
Only the new room travels between them. Earlier device-only rooms stay local.

When Alice sends “Coffee after standup?”, her browser sends the text to her
local server over loopback HTTP. Her server signs the event, stores it and
sends it to Bob’s server over HTTPS. Bob’s server checks the signature and
room permissions before accepting the event. Bob reads his local copy.

**TLS encrypts the traffic between servers. This pilot has no end-to-end
encryption.** Both servers process readable text, including earlier revisions.
SQLite stores that history and the installation’s private signing key without
database encryption. Someone with access to either profile could read the
conversation. Protect the profile and its backups. Use synthetic messages only.

## Which keys do I need?

- **Installation identity.** On first launch, each profile generates a random
  server name and an Ed25519 signing key pair. The private key stays on that
  computer. Its public key lets a peer verify Matrix requests and signed room
  events. A persistent profile keeps that identity across restarts.
- **Transport security.** Enabling a network listener creates a separate TLS
  key and certificate for the selected IP address, unless you supply them.
  Pairing records the peer’s address, certificate and public signing key.
  A later connection must match the approved identity.
- **Participant access.** With `--anon`, choosing a name creates an opaque
  account with a device credential. Two people named Alex have separate
  accounts. With [OIDC](launcher-oidc.md), the local server checks the issuer
  and subject. Each server vouches for its own participants. A server signature
  alone cannot prove which person typed a message. Pairing never gives a remote
  participant a local verified identity.

The signed pairing codes prove that someone controls the keys in the exchange.
To establish that the other key belongs to the person you intended to reach,
compare the fingerprint in person or on a call you trust independently of the
channel used to send the codes.

## Start on each computer

Use two [installed launchers](launcher.md) on the same private IPv4 network,
with separate persistent profiles and accurate clocks. In these examples
Alice uses `192.168.1.5` and Bob uses `192.168.1.6`. Substitute each laptop’s
actual private address.

```sh
# Alice
matrix-chat --anon --peer-only --address 192.168.1.5

# Bob
matrix-chat --anon --peer-only --address 192.168.1.6
```

The default launcher listens only on `127.0.0.1`. The `--peer-only` flag adds
an HTTPS listener for Matrix federation and keeps the browser and administration
on loopback. Allow inbound TCP on the peer port (default 8788) only from the
other computer. Use `--lan` if you also want to invite browser guests.

OpenSSL generates a self-signed certificate valid for 90 days. If you supply
`--tls-cert` and `--tls-key`, pairing requires a current self-signed leaf
certificate with the selected IP in its subject alternative names. A CA-issued
certificate can serve browser guests but this pairing flow requires a
self-signed leaf. Keep both private keys on their original computer.

Each person chooses a name in SuperChat, opens a second terminal and runs
`matrix-chat join`. Enter the two-minute code under **Room members → Connect
terminal** on that same computer. Use the same `--data-dir` for every command
if you selected a custom location.

## Pair by pasting two codes

1. **Alice** runs `matrix-chat pair` and sends Bob just the value of `code`
   from the JSON output. This offer reserves a new, empty room.
2. **Bob** runs `matrix-chat connect`, pastes Alice’s code at the prompt and
   sends Alice just the `code` from his answer.
3. **Alice** runs `matrix-chat accept` and pastes Bob’s answer. The answer
   is signed and tied to this specific offer. Pasting a code starts no connection.
4. **Both** check the peer address and participant, then compare **all eight
   groups of `fingerprint`**. If anything differs or seems unexpected, each
   person runs `matrix-chat decline` and stops.
5. **Bob, then Alice**, each run `matrix-chat approve` and enter the matching
   `fingerprint` at the prompt. Approval lets that installation contact
   the peer. Both approvals and a signed Matrix invitation and join are
   required to use the shared room.
6. **Both** run `matrix-chat status`. When both report `linked`, reload
   SuperChat and choose the shared room. This status reflects membership.
   It does not tell you whether the other person is online.

The offer expires after five minutes. Restarting either launcher discards its
unapproved exchange. Codes contain public keys, addresses and participant
details. Send them privately and keep them out of shell history, logs and
screenshots. You never need to send a private key or a login token.

### Which fingerprint should match?

- **`fingerprint` must match.** It covers both signed messages, including
  both participants, both installations, their endpoints and the room.
  Compare this value and enter it at the approval prompt.
- **`peerFingerprint` normally differs.** Each screen identifies the other
  installation’s server name and signing key.
- **`TLS … SHA-256` identifies one listener’s certificate.** This is the
  value a visiting browser user can check with the host during certificate
  setup. It is separate from the pairing fingerprint.

## Test an interruption

1. Alice asks “Coffee after standup?” Bob replies “Count me in!” and “I’ll
   bring the mugs.” Check that Alice sees both replies.
2. Bob runs `matrix-chat pause`. Alice edits the question to “Can you cover
   my weekend shift?” Bob still sees the coffee question and replies “See
   you in the break room.” Run `matrix-chat status` to inspect queued delivery.
3. Bob runs `matrix-chat resume`. Alice runs `matrix-chat retry` to request
   immediate delivery and history repair. All three earlier replies now need
   review. A new reply to the weekend question stays current.
4. Bob reconfirms one reply, then uses **Reconfirm all** for the other two.
   Check both histories, authors and timestamps. Restart the launchers with
   the same settings and verify the decisions persist.

## Recovery and removal

- **A listener changed.** A new address, port or certificate requires a fresh
  exchange. Keep the same profiles and participants. Repeat the steps above,
  with the original host starting the exchange. Compare the new fingerprint
  and approve on both computers. Both Matrix identities and the room ID stay
  the same.
- **Delivery is blocked.** Check the network, clocks, certificate validity and
  peer status. Retry after correcting the problem. The queue keeps transaction
  IDs. The joining server reuses a signed join after a lost acknowledgement.
  History repair can restore missing events even when both queues are empty.
  For a removal stuck behind another transaction, follow the
  [interrupted join recovery notes](dynamic-membership.md#when-a-join-response-is-lost).
  Preserve both stores and the ordered queue.
- **End room membership.** The original host runs `matrix-chat remove`.
  If a peer is offline, let both sides reconnect and verify removal and
  delivery before disconnecting. The remote member can retain earlier data.
- **End trust.** Run `matrix-chat disconnect` on both computers. Each command
  revokes trust locally and stops further exchange. It cannot erase the
  other computer’s copy. This pilot supports one current peer and one shared
  room per profile. The same profile cannot pair with a revoked server name
  again. This keeps old queued data out of a new room. Use `pause` for a
  temporary interruption.

## Protocol and verification

The launcher extension `org.mieweb.matrix-chat.pair/1` establishes trust through
the offer and answer. Local rooms created with `m.federate: false` stay private
to the original server.

Chat, edits, invitations, joins and delivery use
[native Matrix federation](native-federation.md). SuperChat’s
[revision context and reconfirmation events](superchat-events.md) travel
through that signed room history. General-purpose Matrix clients do not need
to implement the pairing extension. Server discovery and arbitrary internet
federation are outside this pilot.

From a source checkout with Node 24 and OpenSSL 3, run the pairing tests.

```sh
npm run build && node --test test/launcher-pair.test.mjs
```

These tests use independent profiles, SQLite databases and HTTPS listeners on
loopback. To test across physical devices, use the two-laptop exercise above.
The [Synapse comparison](native-federation.md#optional-synapse-interoperability-test)
exercises the protocol separately.
