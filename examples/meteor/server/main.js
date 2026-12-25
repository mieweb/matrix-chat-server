import { Accounts } from 'meteor/accounts-base'
import { Meteor } from 'meteor/meteor'
import { Mongo } from 'meteor/mongo'
import { WebApp } from 'meteor/webapp'
import { createDocumentStorage, createMatrixServer } from '@mieweb/matrix-chat-server'

Accounts.config({ forbidClientAccountCreation: true })
const rows = new Mongo.Collection('matrix_state', { defineMutationMethods: false })
// Mixed-case Meteor IDs cannot be folded to lowercase. Escape them with a
// reserved prefix and keep simple IDs like 123 unchanged.
function localPart(userId) {
  return /^[a-z0-9._+-]+$/.test(userId) ? userId : '=' + Buffer.from(userId).toString('hex')
}

const chat = createMatrixServer({
  serverName: 'hospital.example.org',
  storage: createDocumentStorage(rows.rawCollection()),
  federation: false,
  identity: {
    authenticate: (userId) => ({ id: localPart(userId) }),
    async isActive(id) {
      const _id = id.startsWith('=') ? Buffer.from(id.slice(1), 'hex').toString() : id
      if (localPart(_id) !== id) return false
      return !!(await Meteor.users.findOneAsync(
        { _id, matrixDisabled: { $ne: true } },
        { fields: { _id: 1 } },
      ))
    },
  },
})

Meteor.methods({
  async 'matrix.exchange'() {
    if (!this.userId) throw new Meteor.Error(401, 'Sign in first')
    return chat.exchange(this.userId)
  },
})

WebApp.handlers.use('/_matrix/client', async (req, res) => {
  const controller = new AbortController()
  res.once('close', () => controller.abort())
  const headers = new Headers()
  for (const name of ['authorization', 'content-type']) {
    if (req.headers[name]) headers.set(name, req.headers[name])
  }
  const response = await chat.handle(
    new Request('http://localhost/_matrix/client' + req.url, {
      method: req.method,
      headers,
      signal: controller.signal,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : req,
      duplex: 'half',
    }),
  )
  res.writeHead(response.status, Object.fromEntries(response.headers))
  res.end(Buffer.from(await response.arrayBuffer()))
})
