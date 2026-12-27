import { randomBytes, verify } from 'node:crypto'
import { createMatrixServer } from '@mieweb/matrix-chat-server'

// Offline example. The host supplies its trusted public key and a signer.
// The database holds only a public binding. Never replace it during recovery.
export async function openVerifiedHost(options, signer, { initialize = false } = {}) {
  const { storage, serverName } = options
  const chat = createMatrixServer(options)
  const key = serverName + '/signing-identity'
  try {
    const { keyId, publicKey } = signer
    if (
      typeof keyId !== 'string' ||
      !/^ed25519:[a-zA-Z0-9_]+$/.test(keyId) ||
      publicKey.type !== 'public' ||
      publicKey.asymmetricKeyType !== 'ed25519'
    )
      throw new Error()
    const binding = JSON.stringify({
      serverName,
      keyId,
      publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    })
    const saved = await storage.read(key)
    if (initialize) {
      if (saved || (await storage.read(serverName + '/rooms'))) throw new Error()
    } else if (saved?.data !== binding) throw new Error()

    // A separate random challenge proves possession on every start. This
    // byte string is local to the drill and cannot be a Matrix JSON request.
    const challenge = Buffer.concat([
      Buffer.from('SuperChat offline restore\0' + binding + '\0'),
      randomBytes(32),
    ])
    const signature = await signer.sign(Buffer.from(challenge))
    if (!verify(null, challenge, publicKey, signature)) throw new Error()
    if (initialize && !(await storage.compareAndSwap(key, 0, binding))) throw new Error()
  } catch {
    // Signer errors can contain key references or host credentials.
    throw new Error('Signing identity verification failed')
  }
  return chat
}
