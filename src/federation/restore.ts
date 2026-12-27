import { randomBytes } from 'node:crypto'
import { assertServerName } from '../server-name.js'
import type { Storage } from '../storage.js'
import { publicKey, signature, verified, type Signer } from './signing.js'

type Pin = { keyId: string; publicKey: string }

export function identityCheck(name: string, storage: Storage, pin: Pin, requireExisting: boolean) {
  if (typeof requireExisting !== 'boolean') throw new Error('Invalid federation identity policy')
  const binding = name + '/federation/identity'
  const expected = JSON.stringify({ keyId: pin.keyId, publicKey: pin.publicKey })
  return async () => {
    let row = await storage.read(binding)
    if (!row && !requireExisting) {
      if (await storage.compareAndSwap(binding, 0, expected)) return
      row = await storage.read(binding)
    }
    if (row?.data !== expected) throw new Error('Federation signing identity mismatch')
  }
}

/** Check the restored binding and private key against an independently saved public pin.
 * This never writes a binding, sends traffic or recovers pending records. */
export async function verifyFederationRestore(options: {
  serverName: string
  storage: Storage
  signer: Signer
  expected: Pin
}) {
  try {
    const { serverName, storage, signer, expected } = options
    assertServerName(serverName)
    const pin = { keyId: expected.keyId, publicKey: expected.publicKey }
    const challenge = { server_name: serverName, nonce: randomBytes(32).toString('base64url') }
    if (
      signer.keyId !== pin.keyId ||
      publicKey(signer) !== pin.publicKey ||
      !verified(challenge, pin.publicKey, signature(challenge, signer))
    )
      throw new Error()
    await identityCheck(serverName, storage, pin, true)()
  } catch {
    throw new Error('Federation restore verification failed')
  }
}
