// Run this entry point before Meteor installs its CommonJS loader. Keep the
// lab's native ESM imports and Meteor's server package resolution independent.
const { resolve } = require('node:path')
module.exports.createLab = async (options) => {
  const { createLab } = await import('../lab.mjs')
  return createLab(options)
}
process.env.MATRIX_LAB_MODULE = __filename
if (process.env.SC_LAB_MONGO_URI) {
  process.env.MONGO_URL = process.env.SC_LAB_MONGO_URI
  delete process.env.SC_LAB_MONGO_URI
}
require(resolve(process.argv[2]))
