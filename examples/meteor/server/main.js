import { Accounts } from 'meteor/accounts-base'
import { Meteor } from 'meteor/meteor'
import { Mongo } from 'meteor/mongo'
import { WebApp } from 'meteor/webapp'
import { createDocumentStorage, createMatrixServer } from '@mieweb/matrix-chat-server'
import { mountMatrix } from './mount.mjs'

Accounts.config({ forbidClientAccountCreation: true })
const rows = new Mongo.Collection('matrix_state', { defineMutationMethods: false })
// Mixed-case Meteor IDs cannot be folded to lowercase. Escape them with a
// reserved prefix and keep simple IDs like 123 unchanged.
function localPart(userId) {
  return /^[a-z0-9._+-]+$/.test(userId) ? userId : '=' + Buffer.from(userId).toString('hex')
}

const options = {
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
}
const chat = createMatrixServer(options)
mountMatrix(WebApp.handlers, chat.handle, options)

Meteor.methods({
  async 'matrix.exchange'() {
    if (!this.userId) throw new Meteor.Error(401, 'Sign in first')
    return chat.exchange(this.userId)
  },
})
