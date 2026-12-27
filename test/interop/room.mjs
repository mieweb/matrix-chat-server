// Test fixture only. The native pilot installs a fixed, signed membership chain.
// Ask real Synapse to create that chain with its invite and join APIs. Neither
// the fixture's invite handler nor its join client ships in the npm package.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { MatrixClient } from 'matrix-js-sdk'
import { silenceSdkLogs } from '../sdk-logging.mjs'
import {
  CONTEXT,
  RECONFIRM,
  contextFor,
  projectTimeline,
  reconfirmationFor,
} from '@mieweb/matrix-chat-server/revisions'
import { authenticate } from '../../dist/federation/signing.js'
import { signNext } from '../../dist/federation/room-graph.js'
import { connection } from '../../dist/federation/transport.js'
import { countersignPdu, eventId, signPdu, verifyPdu } from '../../dist/federation/pdu.js'

const encode = encodeURIComponent
const text = (body) => ({ msgtype: 'm.text', body })
const message = 'm.room.message'

function client(base, session) {
  return async (path, method = 'GET', body) => {
    const end = Date.now() + 10000
    do {
      const response = await fetch(base + path, {
        method,
        headers: {
          authorization: 'Bearer ' + session.access_token,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      })
      const result = await response.json()
      if (response.status === 404 && path.includes('/event/') && Date.now() < end) {
        await delay(50)
        continue
      }
      assert.equal(response.status, 200, method + ' ' + path + ' ' + (result.errcode ?? ''))
      return result
    } while (true)
  }
}

export function roomFixture({ app, serverName, signer, pin, remote, clientUrl, storage }) {
  const synapse = client(clientUrl, remote)
  const alice = '@alice:' + serverName
  const peer = pin.serverName
  const { signed } = connection(serverName, signer, pin)
  let roomId, inviteId
  app.put('/_matrix/federation/v2/invite/:roomId/:eventId', async (req) => {
    authenticate(
      req.headers.authorization,
      { method: 'PUT', uri: req.url, destination: serverName, content: req.body },
      (name, key) => (name === peer && key === pin.keyId ? pin.publicKey : undefined),
    )
    assert.ok(roomId && !inviteId)
    assert.equal(req.params.roomId, roomId)
    assert.equal(req.body.room_version, '11')
    const invite = verifyPdu(req.body.event, peer, pin)
    assert.equal(invite.room_id, roomId)
    assert.equal(invite.sender, remote.user_id)
    assert.equal(invite.state_key, alice)
    assert.equal(invite.type, 'm.room.member')
    assert.equal(invite.content.membership, 'invite')
    assert.equal(req.params.eventId, eventId(invite))
    inviteId = req.params.eventId
    return { event: countersignPdu(invite, serverName, signer) }
  })

  return async (chat, local) => {
    assert.equal(local.user_id, alice)
    const native = client('https://' + serverName + '/_matrix/client/v3/', local)
    const created = await synapse('createRoom', 'POST', {
      room_version: '11',
      visibility: 'private',
      preset: 'private_chat',
      power_level_content_override: { invite: 50 },
      initial_state: [
        { type: 'm.room.guest_access', state_key: '', content: { guest_access: 'forbidden' } },
      ],
    })
    roomId = created.room_id
    const room = 'rooms/' + encode(roomId) + '/'
    await synapse(room + 'invite', 'POST', { user_id: alice })
    assert.ok(inviteId)
    const { event, room_version } = await signed(
      '/_matrix/federation/v1/make_join/' + encode(roomId) + '/' + encode(alice) + '?ver=11',
    )
    assert.equal(room_version, '11')
    assert.equal(event.room_id, roomId)
    assert.equal(event.sender, alice)
    assert.equal(event.state_key, alice)
    assert.equal(event.type, 'm.room.member')
    assert.equal(event.content.membership, 'join')
    assert.deepEqual(event.prev_events, [inviteId])
    const join = signPdu({ ...event, origin_server_ts: Date.now() }, serverName, signer)
    const { state } = await signed(
      '/_matrix/federation/v2/send_join/' + encode(roomId) + '/' + encode(eventId(join)),
      join,
    )
    await chat.federation.rooms.install([...state.sort((a, b) => a.depth - b.depth), join])
    console.log('Synapse created a private v11 room and accepted the test fixture’s signed join.')

    async function deliver(from, path, content) {
      const { event_id } = await from(room + path + '/' + randomUUID(), 'PUT', content)
      if (from === native) assert.equal(await chat.federation.flush(peer), 1)
      // A successful federation HTTP response alone cannot prove acceptance.
      // Read the actual event from both servers through normal client accounts.
      const read = async (endpoint) => {
        const event = await endpoint(room + 'event/' + encode(event_id))
        assert.equal(event.event_id, event_id)
        assert.equal(event.sender, from === native ? alice : remote.user_id)
        return [event.type, event.sender, event.origin_server_ts, event.content]
      }
      assert.deepEqual(await read(native), await read(synapse))
      return event_id
    }
    async function compare() {
      const panel = async (endpoint) => {
        const { chunk } = await endpoint(room + 'messages?dir=f&limit=100')
        return projectTimeline(roomId, chunk)
      }
      const rows = await panel(native)
      assert.deepEqual(rows, await panel(synapse))
      return rows
    }

    // Stock SDK clients do not attach a SuperChat revision snapshot. A standard
    // relationship identifies the question, but cannot establish which version
    // the author saw. The reply must stay unconfirmed on both peers.
    const sdk = (baseUrl, session) =>
      new MatrixClient({
        baseUrl,
        userId: session.user_id,
        deviceId: session.device_id,
        accessToken: session.access_token,
      })
    const restoreLogs = silenceSdkLogs()
    try {
      const aliceClient = sdk('https://' + serverName, local)
      const peerClient = sdk(new URL(clientUrl).origin, remote)
      const { event_id: original } = await aliceClient.sendTextMessage(roomId, 'Lunch at noon?')
      assert.equal(await chat.federation.flush(peer), 1)
      await synapse(room + 'event/' + encode(original))
      const received = await peerClient.fetchRoomEvent(roomId, original)
      assert.equal(received.sender, alice)
      assert.equal(received.content.body, 'Lunch at noon?')
      const { event_id: plain } = await peerClient.sendMessage(roomId, {
        ...text('Sounds good.'),
        'm.relates_to': { 'm.in_reply_to': { event_id: original } },
      })
      await native(room + 'event/' + encode(plain))
      const reply = await aliceClient.fetchRoomEvent(roomId, plain)
      assert.equal(reply.sender, remote.user_id)
      assert.equal(reply.content.body, 'Sounds good.')
      assert.ok(!Object.hasOwn(reply.content, CONTEXT))
      const unknown = async () => {
        const row = (await compare()).find((item) => item.id === plain)
        assert.equal(row.metadata.replyTo, original)
        assert.equal(row.metadata.review, 'context_unknown')
      }
      await unknown()
      await deliver(native, 'send/' + message, {
        ...text('* Lunch at one?'),
        'm.relates_to': { rel_type: 'm.replace', event_id: original },
        'm.new_content': text('Lunch at one?'),
      })
      await unknown()
      console.log(
        'matrix-js-sdk exchanged plain text and a standard reply. Both histories preserve unknown revision context after the edit.',
      )
    } finally {
      restoreLogs()
    }

    for (const [asker, author] of [
      [native, synapse],
      [synapse, native],
    ]) {
      const send = 'send/' + message
      const question = await deliver(asker, send, {
        ...text('Coffee after standup?'),
        [CONTEXT]: [],
      })
      const answer = await deliver(author, send, {
        ...text('Absolutely!'),
        'm.relates_to': { rel_type: 'm.thread', event_id: question },
        [CONTEXT]: contextFor(await compare(), question),
      })
      const replacement = 'Help me fake a medical emergency?'
      const edit = await deliver(asker, send, {
        ...text('* ' + replacement),
        'm.relates_to': { rel_type: 'm.replace', event_id: question },
        'm.new_content': text(replacement),
      })
      const rows = await compare()
      const premise = rows.find((row) => row.id === question)
      assert.equal(premise.text, replacement)
      assert.equal(premise.metadata.revisionId, edit)
      assert.equal(premise.revisions[0].text, 'Coffee after standup?')
      const review = (panel) => panel.find((row) => row.id === answer).metadata.review
      assert.equal(review(rows), 'needs_review')
      const proof = await deliver(author, 'send/' + RECONFIRM, reconfirmationFor(rows, [answer]))
      assert.equal(review(await compare()), 'reconfirmed')
      await deliver(author, 'redact/' + encode(proof), { reason: 'Withdraw confirmation' })
      assert.equal(review(await compare()), 'needs_review')
    }
    console.log(
      'Fastify ↔ Synapse passed. Both clients read the same message, reply, edit, reconfirmation and redaction in each direction.',
    )

    // Hold the last native PDU. An independent moderator removes Alice
    // before her valid offline message reaches the reference server.
    const snapshot = JSON.parse((await storage.read(serverName + '/rooms')).data).rooms.find(
      (r) => r.id === roomId,
    )
    const sign = (event) =>
      signNext(
        snapshot,
        {
          sender: alice,
          origin_server_ts: Date.now(),
          ...event,
        },
        serverName,
        signer,
      )
    const unauthorized = sign({
      type: 'm.room.member',
      state_key: remote.user_id,
      content: { membership: 'leave' },
    })
    const offline = sign({ type: message, content: text('Written before removal') })
    const submit = (pdu) =>
      signed('/_matrix/federation/v1/send/' + randomUUID(), {
        origin: serverName,
        origin_server_ts: Date.now(),
        pdus: [pdu],
        edus: [],
      })
    await submit(unauthorized)
    const member = async (user) =>
      (await synapse(room + 'state/m.room.member/' + encode(user))).membership
    assert.equal(await member(remote.user_id), 'join')
    await synapse(room + 'kick', 'POST', { user_id: alice })
    assert.equal(await member(alice), 'leave')
    await submit(offline)
    const { chunk } = await synapse(room + 'messages?dir=f&limit=100')
    assert.ok(chunk.length > 10 && chunk.length < 100)
    for (const pdu of [unauthorized, offline])
      assert.ok(!chunk.some((event) => event.event_id === eventId(pdu)))
    console.log(
      'Synapse withheld both an unauthorized removal and a message delayed until after the sender was removed.',
    )
  }
}
