import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { Mongo } from 'meteor/mongo'
import { WebApp } from 'meteor/webapp'

// Only the public lab gateway may reach this synthetic backend.
const modulePath = process.env.MATRIX_LAB_MODULE
if (process.env.BIND_IP !== '127.0.0.1' || !modulePath || !isAbsolute(modulePath))
  throw new Error('Set a loopback bind address and an absolute lab module path')

// Load the same server module as the other demo hosts with Node's native
// resolver. It lives alongside the bundle, outside Meteor's module graph.
const { createLab } = createRequire(modulePath)(modulePath)
const rows = new Mongo.Collection('superchat_matrix_lab', { defineMutationMethods: false })
const handle = await createLab({ engine: 'meteor', collection: rows.rawCollection() })

WebApp.handlers.use(async (req, res) => {
  if (!req.url.startsWith('/_matrix/client/') && !req.url.startsWith('/matrix/api/')) {
    res.writeHead(404).end()
    return
  }
  const controller = new AbortController()
  res.once('close', () => controller.abort())
  try {
    const request = new Request('http://127.0.0.1' + req.url, {
      method: req.method,
      headers: req.headers,
      signal: controller.signal,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : req,
      duplex: 'half',
    })
    const response = await handle(request)
    const body = Buffer.from(await response.arrayBuffer())
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(body)
  } catch {
    if (!controller.signal.aborted)
      res.writeHead(500, { 'content-type': 'application/json' }).end('{"errcode":"M_UNKNOWN"}')
  }
})
