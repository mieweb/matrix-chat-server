import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import test from 'node:test'
import { CONTEXT } from '../dist/revisions.js'
import { createMatrixServer, createMemoryStorage } from '../dist/index.js'

for (const action of ['leave', 'kick']) {
  test(
    'a local ' + action + ' retires review notices before rejoin and the next push drain',
    async () => {
      const deliveries = []
      const options = {
        serverName: 'local.test',
        storage: createMemoryStorage(),
        identity: { authenticate: (id) => ({ id }), isActive: () => true },
        push: { subscribed: () => true, deliver: (notice) => deliveries.push(notice.editId) },
        federation: {
          signer: { keyId: 'ed25519:test', privateKey: generateKeyPairSync('ed25519').privateKey },
          peers: [],
          rooms: true,
          dynamicMembership: true,
        },
      }
      const chat = createMatrixServer(options)
      const { membership } = chat.federation.rooms
      const alice = await chat.exchange('alice')
      const sam = await chat.exchange('sam')
      const id = await membership.create(alice.user_id)
      const join = async () => {
        await membership.invite(id, alice.user_id, sam.user_id)
        await membership.join(id, sam.user_id)
      }
      const request = async (actor, path, content) => {
        const response = await chat.handle(
          new Request('https://local.test/_matrix/client/v3/' + path, {
            method: content ? 'PUT' : 'GET',
            headers: { authorization: 'Bearer ' + actor.access_token },
            body: JSON.stringify(content),
          }),
        )
        assert.equal(response.status, 200)
        return response.json()
      }
      const route = 'rooms/' + encodeURIComponent(id) + '/send/m.room.message/'
      const send = async (actor, body, extra) =>
        (await request(actor, route + randomUUID(), { msgtype: 'm.text', body, ...extra })).event_id
      const reviews = async () =>
        (await request(sam, 'sync')).account_data.events.map((e) => e.content.edit_id)
      await join()
      const question = await send(alice, 'Coffee?')
      await send(sam, 'Yes', {
        'm.relates_to': { rel_type: 'm.thread', event_id: question },
        [CONTEXT]: [{ event_id: question, revision_id: question }],
      })
      const edit = (body) =>
        send(alice, '* ' + body, {
          'm.new_content': { msgtype: 'm.text', body },
          'm.relates_to': { rel_type: 'm.replace', event_id: question },
        })
      const before = await edit('Tea?')
      assert.deepEqual(await reviews(), [before])
      if (action === 'leave') await membership.leave(id, sam.user_id)
      else await membership.kick(id, alice.user_id, sam.user_id)
      await join()
      // The worker first reads the durable queue after Sam has already returned.
      const worker = createMatrixServer(options)
      assert.equal(await worker.deliverPending(), 0)
      assert.deepEqual(deliveries, [])
      assert.deepEqual(await reviews(), [])
      const after = await edit('Lunch?')
      assert.equal(await worker.deliverPending(), 1)
      assert.deepEqual(deliveries, [after])
      assert.deepEqual(await reviews(), [after])
    },
  )
}
