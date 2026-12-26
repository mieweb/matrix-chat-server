// Check the installed peer keys without changing any room or creating a lab
// workspace. Every HTTPS request uses the same verification as native delivery.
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
  await Promise.all(partners.map((peer) => chat.federation.verifyPeer(peer.serverName)))
  console.log(engine, 'verified both native peer keys over HTTPS')
}
