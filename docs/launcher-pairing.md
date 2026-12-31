# How SuperChat installations share rooms

Alice wants to invite Bob and Carol into `#design` and discuss a budget
with Bob in `#operations`. Each person runs one local server. Alice and Bob
keep both conversations. Carol receives only `#design`. Their computers
can communicate on a private network without internet access.

**The launchers generate the keys. You decide whom to trust.** Each guest
compares a shared fingerprint with the room owner. The guest then relies on
the owner’s signed introductions to the other servers in this room.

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
encryption.** Each participating server can read the messages and earlier revisions.
SQLite stores that history and the installation’s private signing key without
database encryption. Someone with access to a member’s profile could read the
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

Start with an [installed launcher](launcher.md) on each computer. Use a
private IPv4 network and keep the clocks accurate. The room creator issues
a separate invitation for each person. Finish or decline the current
invitation before starting another on the same profile.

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
   He checks the room, host and address before typing `send`.
4. **Bob** types `allow` only if he trusts Alice to introduce current and
   future participants in this room. This lets her share his display name,
   Matrix user ID, server name, network address, public signing key and TLS
   certificate with their servers. Bob’s server will also use the addresses
   Alice supplies to contact other members directly. If he declines, the
   launcher cancels the exchange before sending his answer.
5. **Both** check the other participant and address. Compare **all eight
   fingerprint groups** in person or on an independently trusted call. If
   anything looks wrong, cancel. Only if everything matches, both type `yes`.
6. **Both** wait for `Linked`. Bob should see Alice’s earlier message and
   Alice should see his reply. If SuperChat keeps a draft or a previously
   selected conversation open, use the room selector to open `#design`.

Links from `mxchat share` with a `#invite=` fragment grant browser access
only. They cannot be used with `mxchat join`. Keep invitations out of shell
history, logs and screenshots. Never share private keys or login tokens.

## Add a third person and a second room

Leave Alice’s and Bob’s servers running. Open a second terminal on each
computer using the same profile. Use a fresh invitation each time and
repeat the consent and fingerprint checks.

1. **Add Carol to design.** Alice runs `mxchat invite --room design`
   again. Carol starts her own server with `mxchat join --anon` and pastes
   the new invitation. She receives the earlier conversation, including
   Bob’s reply.
2. **Open operations for Alice and Bob.** After Carol joins, Alice runs
   `mxchat invite --room operations`. Bob runs `mxchat join` on the same
   computer he already uses for `design` and pastes Alice’s new invitation.

Only the room creator can invite someone to that room. Bob can also
create and host his own rooms on this server.

Run `mxchat rooms` on each computer. Carol should see `design` and her local
room. She has no access to `operations`. If two rooms share a name, copy the
full ID from `mxchat rooms` and use it in single quotes after `--room`.
Run `mxchat who --room design` to see everyone’s full Matrix user ID.

Once all three see each other in `design`, have Bob and Carol exchange a
message. After both guests have synced the introductions and membership,
they can keep exchanging messages directly while Alice’s server is offline.
Alice catches up when she returns. She needs to be online to invite another
member or remove someone.

## Start, reuse and restart the servers

Both `invite` and `join` start or reuse a local browser service on
`127.0.0.1` and an HTTPS listener for peers. Allow inbound TCP on the peer
port only from the participating computers. Use `--address 192.168.1.5`
with your own private IPv4 address to select an interface, `--lan-port`
for the peer port (default 8788) and `--port` for the browser port
(default 8787). Use `--no-open` to open the URL yourself.
For [OIDC](launcher-oidc.md), replace `--anon` with `--oidc ISSUER --client-id ID`.

One database, `~/.mxchat/chat.sqlite`, holds every room in the profile.
For a different profile, append the same `--data-dir PATH` to every command
on that computer. With a running server, use `mxchat invite --room design`
or `mxchat join` in a second terminal. This reuses the server’s sign-in
settings and enables a peer listener if needed. For a different address
or TLS identity, stop the server and restart it with those settings first.

**Upgrading a profile.** Stop the previous launcher and back up the whole
profile directory. Reuse the same sign-in settings and data directory.
For a profile still under `~/.matrix-chat`, pass `--data-dir ~/.matrix-chat`.
Starting the peer listener migrates existing approvals and pauses in place.
Older pairs keep their two-person privacy settings. To add more people,
create a new room under a different name and invite everyone separately.
The old conversation stays in the original room.

Press Ctrl+C in the terminal that started a server to stop it. To resume
sync, run `mxchat --anon --peer-only` on each stopped computer with the
original profile, address, ports and sign-in settings. Reopen the same
browser account. No new invitation is needed. To invite browser guests
as well, replace `--peer-only` with `--lan`.

OpenSSL generates a self-signed certificate valid for 90 days. If you supply
`--tls-cert` and `--tls-key`, pairing requires a current self-signed leaf
certificate with the selected IP in its subject alternative names. A CA-issued
certificate can serve browser guests but this pairing flow requires a
self-signed leaf. Keep both private keys on their original computer.

## Pair manually with two codes

Use these steps for a private two-person room on a profile without links,
or to renew a specific connection. New manual pairs do not enable group
introductions. Start each server with `mxchat --anon --peer-only`. Sign in
and run `mxchat attach` in a second terminal on each computer. Approve its
code in that computer’s browser.

1. **Alice** runs `mxchat pair` for a new empty room. For an existing
   link, she runs `mxchat rooms`, then `mxchat pair --room 'ROOM_ID' --member FULL_MXID`.
   She substitutes the full quoted room ID and Bob’s full Matrix user ID.
   She sends Bob just the value of `code` from the JSON output.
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

Use the room shared only by Alice and Bob for this exercise. A group can
still receive messages through other members during a direct connection
pause. Run `mxchat status` and copy the other computer’s `peer` value in
place of `SERVER`. Use `mxchat status --peer SERVER` to inspect that link
across rooms. A guest’s `introduced` list identifies other servers the
owner has introduced. The `pending` count covers the whole profile.

1. Alice asks “Coffee after standup?” Bob replies “Count me in!” and “I’ll
   bring the mugs.” Check that Alice sees both replies.
2. Bob runs `mxchat pause --peer SERVER`. This pauses direct traffic with
   Alice’s server in **all their rooms**. Alice edits the question to “Can you cover
   my weekend shift?” Bob still sees the coffee question and replies “See
   you in the break room.” Run `mxchat status` to inspect queued delivery.
3. Bob runs `mxchat resume --peer SERVER`. Alice runs `mxchat retry` to request
   immediate delivery and history repair. All three earlier replies now need
   review. A new reply to the weekend question stays current.
4. Bob reconfirms one reply, then uses **Reconfirm all** for the other two.
   Check both histories, authors and timestamps. Restart the launchers with
   the same settings and verify the decisions persist.

## Recovery and removal

- **A listener changed.** A new address, port or certificate requires a fresh
  exchange. For a single pair, keep the same profiles and participants and
  repeat the manual exchange with the original host starting it. Compare the
  new fingerprint and approve on both computers. In a group, conflicting
  addresses or certificates block introductions. Keep listener settings
  stable across restarts. A new address cannot silently replace one that
  other members already approved.
- **Delivery is blocked.** Check the network, clocks, certificate validity and
  peer status. Retry after correcting the problem. The queue keeps transaction
  IDs. The joining server reuses a signed join after a lost acknowledgement.
  History repair can restore missing events even when both queues are empty.
  For a removal stuck behind another transaction, follow the
  [interrupted join recovery notes](dynamic-membership.md#when-a-join-response-is-lost).
  Preserve both stores and the ordered queue.
- **Remove one person from one room.** Alice copies Bob’s full Matrix
  user ID from `mxchat who --room design` and substitutes it for `FULL_MXID`
  in `mxchat remove --room design --member FULL_MXID`. Bob keeps his
  membership in `operations`. When all servers sync, Bob loses access to
  `design` through the client. If Bob missed a message while offline, the
  [signed removal](dynamic-membership.md#when-the-removed-server-missed-an-event)
  ends access without fetching that message. Copies already delivered can
  remain on disk. A fresh invitation and successful join can share the full
  room history again. Other members retain the historical signing key to verify past events.
  That key alone cannot open a network connection or authorize new requests.
- **Revoke a server across rooms.** Verify outstanding removals and delivery
  before disconnecting. `mxchat disconnect --peer SERVER` permanently
  revokes trust on this computer for that server across every room. The same
  profile cannot pair with the revoked server again. For a temporary outage
  use `mxchat pause --peer SERVER` and `mxchat resume --peer SERVER`.

## Protocol and verification

The launcher extension `org.mieweb.matrix-chat.pair/1` establishes trust through
the offer and answer. For group rooms, the owner signs a list of introductions
for the requesting server and room (`org.mieweb.mxchat.roster/1`). The guest
verifies the signature, a fresh request nonce and each server’s identity
before accepting the list. The guest trusts the owner to introduce new
servers without a separate fingerprint call for every pair. Local rooms
created with `m.federate: false` stay private to the original server.

Chat, edits, invitations, joins and delivery use
[native Matrix federation](native-federation.md). SuperChat’s
[revision context and reconfirmation events](superchat-events.md) travel
through that signed room history. General-purpose Matrix clients do not need
to implement the pairing extension. Server discovery and arbitrary internet
federation are outside this pilot.

From a source checkout with Node 24 and OpenSSL 3, run the pairing tests.

```sh
npm run build
node --test test/launcher-pair.test.mjs test/launcher-invitation.test.mjs \
  test/launcher-join.test.mjs test/launcher-rooms.test.mjs test/launcher-roster.test.mjs
```

These tests use independent profiles, SQLite databases and HTTPS listeners on
loopback. To test across physical devices, use the three-person example above.
The [Synapse comparison](native-federation.md#optional-synapse-interoperability-test)
exercises the protocol separately.
