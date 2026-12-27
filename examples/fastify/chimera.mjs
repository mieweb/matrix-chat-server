// Supply the host's existing MongoDB driver connection and account callbacks.
// No application login endpoint or database credentials are created by the plugin.
import { createDocumentStorage, createMatrixServer } from '@mieweb/matrix-chat-server'

export async function mountChat(app, { serverName, identity, database, federation = false }) {
  const chat = createMatrixServer({
    serverName,
    identity,
    federation,
    storage: createDocumentStorage(database.collection('matrix_state')),
  })
  await app.register(chat.fastify())
  return chat
}
