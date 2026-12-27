// Generate real v11 branches for both the TypeScript and independent Synapse
// resolvers. Each branch is linear until the final, multi-way merge.
import { generateKeyPairSync } from 'node:crypto'
import { publicKey } from '../../dist/federation/signing.js'
import { roomSetup, signNext, link } from '../../dist/federation/room-graph.js'
import { countersignPdu } from '../../dist/federation/pdu.js'
import { applyMembership } from '../../dist/federation/member-events.js'
import { resolvedState } from '../../dist/federation/state-resolution.js'

function host(name) {
  const server = name + '.test'
  const signer = { keyId: 'ed25519:test', privateKey: generateKeyPairSync('ed25519').privateKey }
  const user = '@' + name + ':' + server
  return { server, signer, user }
}

export async function vectors() {
  const owner = host('alex'),
    sam = host('sam'),
    jordan = host('jordan')
  const setup = roomSetup(
    owner.server,
    owner.signer,
    () => ({ keyId: owner.signer.keyId, publicKey: publicKey(owner.signer) }),
    async () => true,
  )
  const room = await setup.createDynamic(owner.user)
  const start = room.events.at(-1).origin_server_ts
  function branch(parent, ...actions) {
    const copy = structuredClone(parent)
    for (const [kind, target, offset, reason = kind] of actions) {
      const actor = kind === 'invite' || kind === 'kick' ? owner : target
      const member = {
        type: 'm.room.member',
        state_key: target.user,
        sender: actor.user,
        origin_server_ts: start + offset,
        content: { membership: kind === 'kick' ? 'leave' : kind, reason },
      }
      const pdu = signNext(copy, member, actor.server, actor.signer)
      applyMembership(
        copy,
        kind === 'invite' ? countersignPdu(pdu, target.server, target.signer) : pdu,
        owner.server,
      )
    }
    return copy
  }
  const invited = branch(room, ['invite', sam, 1])
  const joined = branch(invited, ['join', sam, 2])
  const kicked = branch(joined, ['kick', sam, 3])
  const left = branch(joined, ['leave', sam, 4])
  const rejoined = branch(kicked, ['invite', sam, 5], ['join', sam, 6])
  const independent = branch(joined, ['invite', jordan, 7], ['join', jordan, 8])
  const check = (name, expected, branches, jordan = false) => ({ name, expected, branches, jordan })
  return [
    check('invite withdrawal versus acceptance', 'leave', [
      branch(invited, ['kick', sam, 3]),
      joined,
    ]),
    check('self-leave versus moderator removal', 'leave', [left, kicked]),
    check('independent membership changes', 'leave', [independent, kicked], true),
    check('equal time removals', 'leave', [kicked, branch(joined, ['kick', sam, 3, 'other'])]),
    check('new invitation after removal', 'join', [left, rejoined]),
    check('three branches and a superseded invite', 'join', [left, rejoined, independent], true),
  ]
}

export function resolve(branches) {
  const merged = structuredClone(branches[0])
  for (const branch of branches.slice(1)) {
    for (const event of branch.events) {
      const id = event.event_id
      if (merged.graph.links[id]) continue
      link(merged, branch.graph.pdus[id], id)
      merged.events.push(event)
    }
  }
  const state = resolvedState(merged)
  return {
    pdus: Object.values(merged.graph.pdus),
    heads: merged.graph.heads,
    resolved: state.map((e) => e.event_id).sort(),
    state,
  }
}

if (process.argv.includes('--reference')) {
  const cases = (await vectors()).map(({ name, branches }) => {
    const { pdus, heads, resolved } = resolve(branches)
    return { name, pdus, heads, resolved }
  })
  process.stdout.write(JSON.stringify(cases))
}
