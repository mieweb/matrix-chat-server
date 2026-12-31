import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { membershipHosts } from './membership-hosts.mjs'

test('a second account bootstrapping a room cannot restore a withdrawn first join', async (t) => {
  const [alice, sam] = await membershipHosts(t)
  const id = await alice.api.create(alice.user)
  const other = '@other:' + sam.serverName
  for (const user of [sam.user, other]) {
    await alice.api.invite(id, alice.user, user)
    alice.drop = '/v2/send_join/'
    await assert.rejects(sam.api.join(id, user), { status: 502 })
  }
  // The creator accepted both joins, but neither response installed a room.
  assert.equal(await sam.room(id), undefined)
  await alice.api.kick(id, alice.user, sam.user)
  const { graph } = await alice.room(id)
  const kick = graph.pdus[graph.heads[0]]
  await alice.signed(sam, '/_matrix/federation/v1/send/' + randomUUID(), {
    origin: alice.serverName,
    origin_server_ts: Date.now(),
    pdus: [kick],
    edus: [],
  })
  sam.start()
  assert.equal(await sam.room(id), undefined)
  assert.deepEqual(await sam.api.invites(sam.user), [])
  assert.deepEqual(await sam.api.invites(other), [{ room_id: id, sender: alice.user }])

  // Retrying the second join only backfills through that join, before the kick.
  await sam.api.join(id, other)
  const messages = 'rooms/' + encodeURIComponent(id) + '/messages?dir=f'
  await sam.request(messages, 'GET', undefined, 403)
  const { access_token } = await sam.chat.exchange('other')
  const response = await sam.app.inject({
    url: '/_matrix/client/v3/' + messages,
    headers: { authorization: 'Bearer ' + access_token },
  })
  assert.equal(response.statusCode, 200)
  await alice.flush(sam)
  assert.equal(await alice.chat.federation.pending(), 0)
  assert.equal((await sam.room(id)).graph.withdrawals, undefined)
  await sam.request(messages, 'GET', undefined, 403)
})
