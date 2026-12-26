// Check the installed peer keys without changing any room or creating a lab
// workspace. Every HTTPS request uses the same verification as native delivery.
import { setTimeout as delay } from 'node:timers/promises'
import { createMatrixServer, createMemoryStorage } from '@mieweb/matrix-chat-server'
import { loadNativeConfig } from '../native/config.mjs'
import { names } from '../engines.mjs'

for (const engine of names) {
  const { serverName, signer, peers } = loadNativeConfig(engine)
  const partners = names.filter((name) => name !== engine).map((name) => peers[name])
  const chat = createMatrixServer({
    serverName,
    storage: createMemoryStorage(),
    identity: { authenticate: () => null, isActive: () => false },
    federation: { signer, peers: partners },
  })
  // A client listener can be up while a peer is still opening its store.
  // Retest both signatures together. A persistent failure stops the switch.
  for (let attempt = 0; ; attempt++) {
    try {
      await Promise.all(partners.map((peer) => chat.federation.verifyPeer(peer.serverName)))
      break
    } catch (error) {
      if (attempt === 3 || error.status !== 502) throw error
      console.log(engine, 'waiting for native peer verification')
      await delay(1000 * 2 ** attempt)
    }
  }
  console.log(engine, 'verified both native peer keys over HTTPS')
}
