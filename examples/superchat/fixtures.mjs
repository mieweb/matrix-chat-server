import { CONTEXT, contextFor } from '@mieweb/matrix-chat-server/revisions'
import { replayArchive } from '../replay/archive.mjs'

export function localActor(id) {
  return id === id.toLowerCase() ? id : '=' + Buffer.from(id).toString('hex')
}

export function fixtureIdentity(samples) {
  const participants = samples.flatMap((sample) => sample.participants)
  const ids = new Map(participants.map(({ id }) => [id, localActor(id)]))
  const active = new Set(ids.values())
  return {
    authenticate: (id) => (ids.has(id) ? { id: ids.get(id) } : null),
    isActive: (id) => active.has(id),
  }
}

export async function seedRooms(chat, serverName, samples) {
  const [coffee, store, five] = samples
  const origin = 'https://fixture.invalid'
  const rooms = []
  async function seed(archive) {
    const result = await replayArchive(chat, archive)
    rooms.push({ id: result.roomId, title: archive.title, people: archive.participants })
    return result
  }
  async function fixture(actor, id, method, path, body) {
    const device = await chat.exchange(actor)
    const response = await chat.handle(
      new Request(origin + '/_matrix/client/v3/rooms/' + encodeURIComponent(id) + '/' + path, {
        method,
        headers: {
          authorization: 'Bearer ' + device.access_token,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    )
    if (!response.ok) throw new Error('Could not seed test room')
  }
  // Riley really joins after Alex edits the question.
  const changed = await seed({
    ...coffee,
    participants: coffee.participants.slice(0, -1),
    actions: coffee.actions.slice(0, -1),
  })
  const riley = coffee.participants.at(-1)
  rooms[0].people = coffee.participants
  await fixture('alex', changed.roomId, 'POST', 'invite', {
    user_id: '@' + riley.id + ':' + serverName,
  })
  await fixture(riley.id, changed.roomId, 'POST', 'join', {})
  const question = changed.messages[0].id
  await fixture(riley.id, changed.roomId, 'PUT', 'send/m.room.message/late', {
    msgtype: 'm.text',
    body: coffee.actions.at(-1).command.text,
    'm.relates_to': { 'm.in_reply_to': { event_id: question } },
    [CONTEXT]: contextFor(changed.messages, question),
  })
  await seed({
    ...five,
    participants: [...five.participants, coffee.participants.find((p) => p.id === 'jordan')],
  })
  await seed(store)
  const standard = await seed({
    ...store,
    title: 'Unknown context',
    actions: store.actions.slice(0, 1),
  })
  await fixture('sam', standard.roomId, 'PUT', 'send/m.room.message/ordinary', {
    msgtype: 'm.text',
    body: 'Yes',
    'm.relates_to': { 'm.in_reply_to': { event_id: standard.messages[0].id } },
  })
  await seed({ ...coffee, title: 'Offline reply', actions: coffee.actions.slice(0, 1) })

  for (const sample of samples.slice(3)) await seed(sample)
  return rooms
}
