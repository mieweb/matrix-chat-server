// Supply the host's existing MongoDB driver connection and account callbacks.
// No application login endpoint or database credentials are created by the plugin.
import {
  createDocumentStorage,
  createEventStorage,
  createMatrixServer,
} from '@mieweb/matrix-chat-server'

export async function mountChat(app, { serverName, identity, database, federation = false }) {
  const chat = createMatrixServer({
    serverName,
    identity,
    federation,
    storage: createEventStorage(
      createDocumentStorage(database.collection('matrix_state')),
      serverName,
    ),
  })
  await app.register(chat.fastify())
  return chat
}
