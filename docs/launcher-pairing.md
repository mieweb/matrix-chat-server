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

If they pair, each laptop runs its own Matrix server. Bob receives the
**full history of the shared room**, including messages Alice sent there
before he joined. Each can keep chatting while disconnected. Separate
local-only rooms such as `#general` stay on their original computer.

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

## Invite someone to keep a local copy

Use two [installed launchers](launcher.md) on a private IPv4 network with
accurate clocks. Each profile supports one active peer and one shared room.

```sh
# Alice’s computer
mxchat invite --anon --room design

# Bob’s computer
mxchat join --anon
```

1. **Both** choose a name in their own SuperChat browser. If the terminal
   prints a two-minute code, enter it on that computer under **Room members
   → Connect terminal**. Only enter a code from your own terminal. Already
   attached terminals skip this step.
2. **Alice** checks the shared room name. The command creates or reopens
   her signed room `#design` (default `#Shared`). She can send a message
   there now. She sends Bob the entire `mxchat://join#…` invitation privately
   and leaves the terminal and listener running. It expires in five minutes.
3. **Bob** pastes the invitation at the prompt, never on the command line.
   He checks the room, host and destination address before typing `send`.
   This sends his name, server address and public keys to Alice.
4. **Both** check the other participant and endpoint. Compare **all eight
   fingerprint groups** in person or on an independently trusted call. If
   anything looks wrong, cancel. Only if everything matches, both type `yes`.
5. **Both** wait for `Linked` after the signed invitation and join. SuperChat
   opens the shared room automatically unless there’s an unsent draft. In
   that case, finish the draft and choose the shared room. Check that Bob
   sees Alice’s earlier message and Alice sees his reply.

Links from `mxchat share` with a `#invite=` fragment grant browser access
only. They cannot be used with `mxchat join`. Keep invitations out of shell
history, logs and screenshots. Never share private keys or login tokens.

## Start, reuse and restart the servers

Each command starts a local browser service on `127.0.0.1` and an HTTPS
listener for peers. Allow inbound TCP on the peer port only from the other
computer. Use `--address 192.168.1.5` with your own private IPv4 address to
select an interface, `--lan-port` for the peer port (default 8788), `--port`
for the browser port (default 8787) or `--no-open` to open the URL yourself.
For [OIDC](launcher-oidc.md), replace `--anon` with `--oidc ISSUER --client-id ID`.

The default database is `~/.mxchat/chat.sqlite`. For a different profile,
append the same `--data-dir PATH` to every command on that computer. With a
running server, use `mxchat invite --room design` or `mxchat join` in a second
terminal. This reuses the server’s sign-in settings and enables a peer
listener if needed. Refresh any browser tab that was open before the peer
listener started. If you specify a different address or TLS identity, stop
the server and restart it with those settings first.

Keep both servers running while chatting. Press Ctrl+C in the terminal
that started a server to stop it. To resume sync, run `mxchat --anon --peer-only`
on each stopped computer with the original profile, address, ports and
sign-in settings. Reopen the same browser account. No new invitation is
needed. Use `--lan` instead of `--peer-only` to also invite browser guests.

OpenSSL generates a self-signed certificate valid for 90 days. If you supply
`--tls-cert` and `--tls-key`, pairing requires a current self-signed leaf
certificate with the selected IP in its subject alternative names. A CA-issued
certificate can serve browser guests but this pairing flow requires a
self-signed leaf. Keep both private keys on their original computer.

## Pair manually with two codes

For a new empty room or to update an existing peer’s address, start each
server with `mxchat --anon --peer-only`. Sign in and run `mxchat attach`
in a second terminal on each computer. Approve its code in that computer’s
browser. The following commands exchange the signed answer manually.

1. **Alice** runs `mxchat pair` and sends Bob just the value of `code`
   from the JSON output. This offer reserves a new, empty room.
2. **Bob** runs `mxchat connect`, pastes Alice’s code at the prompt and
   sends Alice just the `code` from his answer.
3. **Alice** runs `mxchat accept` and pastes Bob’s answer. The answer
   is signed and tied to this specific offer. Pasting a code starts no connection.
4. **Both** check the peer address and participant, then compare **all eight
   groups of `fingerprint`**. If anything differs or seems unexpected, each
   person runs `mxchat decline` and stops.
5. **Bob, then Alice**, each run `mxchat approve` and enter the matching
   `fingerprint` at the prompt. Approval lets that installation contact
   the peer. Both approvals and a signed Matrix invitation and join are
   required to use the shared room.
6. **Both** run `mxchat status`. When both report `linked`, reload
   SuperChat and choose the shared room. This status reflects membership.
   It does not tell you whether the other person is online.

The offer expires after five minutes. Restarting either launcher discards its
unapproved exchange. Codes contain public keys, addresses and participant
details. Send them privately and keep them out of shell history, logs and
screenshots. You never need to send a private key or a login token.

### Which fingerprint should match?

- **`fingerprint` must match.** It covers both signed messages, including
  both participants, both installations, their endpoints and the room.
  Compare this value before typing `yes`. For manual pairing, enter the
  fingerprint itself at the approval prompt.
- **`peerFingerprint` normally differs.** Each screen identifies the other
  installation’s server name and signing key.
- **`TLS … SHA-256` identifies one listener’s certificate.** This is the
  value a visiting browser user can check with the host during certificate
  setup. It is separate from the pairing fingerprint.

## Test an interruption

1. Alice asks “Coffee after standup?” Bob replies “Count me in!” and “I’ll
   bring the mugs.” Check that Alice sees both replies.
2. Bob runs `mxchat pause`. Alice edits the question to “Can you cover
   my weekend shift?” Bob still sees the coffee question and replies “See
   you in the break room.” Run `mxchat status` to inspect queued delivery.
3. Bob runs `mxchat resume`. Alice runs `mxchat retry` to request
   immediate delivery and history repair. All three earlier replies now need
   review. A new reply to the weekend question stays current.
4. Bob reconfirms one reply, then uses **Reconfirm all** for the other two.
   Check both histories, authors and timestamps. Restart the launchers with
   the same settings and verify the decisions persist.

## Recovery and removal

- **A listener changed.** A new address, port or certificate requires a fresh
  exchange. Keep the same profiles and participants. Repeat the manual
  exchange with the original host starting it. Compare the new fingerprint
  and approve on both computers. Both Matrix identities and the room ID stay
  the same.
- **Delivery is blocked.** Check the network, clocks, certificate validity and
  peer status. Retry after correcting the problem. The queue keeps transaction
  IDs. The joining server reuses a signed join after a lost acknowledgement.
  History repair can restore missing events even when both queues are empty.
  For a removal stuck behind another transaction, follow the
  [interrupted join recovery notes](dynamic-membership.md#when-a-join-response-is-lost).
  Preserve both stores and the ordered queue.
- **End room membership.** The original host runs `mxchat remove`.
  If a peer is offline, let both sides reconnect and verify removal and
  delivery before disconnecting. The remote member can retain earlier data.
- **End trust.** Run `mxchat disconnect` on both computers. Each command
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
npm run build
node --test test/launcher-pair.test.mjs test/launcher-invitation.test.mjs test/launcher-join.test.mjs
```

These tests use independent profiles, SQLite databases and HTTPS listeners on
loopback. To test across physical devices, use the two-laptop exercise above.
The [Synapse comparison](native-federation.md#optional-synapse-interoperability-test)
exercises the protocol separately.
