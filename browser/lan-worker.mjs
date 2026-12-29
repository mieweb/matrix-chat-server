// Run inside one disposable computer. No device tokens leave this instance.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { request } from 'node:https'
import { openProfile } from './node_modules/mxchat/cli/profile.mjs'
import { authorization } from './node_modules/mxchat/dist/federation/signing.js'
import {
  CONTEXT,
  RECONFIRM,
  contextFor,
  projectTimeline,
  reconfirmationFor,
} from './node_modules/mxchat/dist/revisions.js'

const [action, arg] = process.argv.slice(2)
const url = 'http://127.0.0.1:8787'
if (action === 'isolation') {
  await assert.rejects(
    fetch('http://' + arg + ':8787/api/info', { signal: AbortSignal.timeout(2000) }),
  )
  process.exit(0)
}
async function api(path, token, data, method = 'GET') {
  const res = await fetch(url + path, {
    method,
    headers: {
      origin: url,
      'content-type': 'application/json',
      ...(token && { authorization: 'Bearer ' + token }),
    },
    body: JSON.stringify(data),
  })
  assert.equal(res.status, 200, path)
  return res.json()
}
if (action === 'ready') {
  await api('/api/info')
  process.exit(0)
}
if (action === 'third') {
  // Use this installation's own identity before its server locks the profile.
  const profile = openProfile({ dataDir: 'profile', mode: 'anon' })
  const { serverName: origin, signingKey: privateKey } = profile
  profile.close()
  const signer = { keyId: 'ed25519:chat', privateKey }
  const ca = readFileSync(0, 'utf8')
  const room = encodeURIComponent(arg)
  const destination = arg.split(':')[1]
  for (const uri of [
    '/_matrix/federation/v1/timestamp_to_event/' + room + '?ts=0&dir=f',
    '/_matrix/federation/v1/make_join/' +
      room +
      '/' +
      encodeURIComponent('@visitor:' + origin) +
      '?ver=11',
  ]) {
    const header = authorization({ origin, destination, method: 'GET', uri }, signer)
    const status = await new Promise((resolve, reject) => {
      request(
        'https://' + process.argv[4] + ':8788' + uri,
        { ca, headers: { authorization: header } },
        (res) => {
          res.resume()
          resolve(res.statusCode)
        },
      )
        .on('error', reject)
        .end()
    })
    assert.ok([401, 403, 404].includes(status))
  }
  process.exit(0)
}
if (action === 'other') {
  const session = await api('/api/session', null, { name: 'Another account' }, 'POST')
  const res = await fetch(
    url + '/_matrix/client/v3/rooms/' + encodeURIComponent(arg) + '/messages?dir=f',
    { headers: { authorization: 'Bearer ' + session.access_token } },
  )
  assert.ok([403, 404].includes(res.status))
  const denied = await fetch(url + '/_matrix/client/v3/join/' + encodeURIComponent(arg), {
    method: 'POST',
    headers: { authorization: 'Bearer ' + session.access_token },
    body: '{}',
  })
  assert.equal(denied.status, 403)
  process.exit(0)
}
if (action === 'init') {
  const session = await api('/api/session', null, { name: arg }, 'POST')
  writeFileSync('session.json', JSON.stringify(session), { mode: 0o600 })
  const { owner } = JSON.parse(readFileSync('profile/running.json'))
  const challenge = await api('/api/command', owner, { action: 'attach' }, 'POST')
  const code = challenge.output.match(/[a-f0-9]{12}$/)[0]
  await api('/api/terminal', session.credential, { code }, 'POST')
  process.exit(0)
}
const session = JSON.parse(readFileSync('session.json'))
const room = '/_matrix/client/v3/rooms/' + encodeURIComponent(arg)
const { chunk } = await api(room + '/messages?dir=f&limit=100', session.access_token)
const rows = projectTimeline(arg, chunk)
const root = rows[0]
const text = (body) => ({ msgtype: 'm.text', body })
const send = (body, type = 'm.room.message') =>
  api(room + '/send/' + type + '/' + randomUUID(), session.access_token, body, 'PUT')
switch (action) {
  case 'direct':
    await send(text('Direct from Pat while Alex is offline'))
    break
  case 'ask':
    await send(text('Coffee?'))
    break
  case 'reply':
    assert.equal(root.text, 'Coffee?')
    await send({
      ...text('Yes'),
      [CONTEXT]: contextFor(rows, root.id),
      'm.relates_to': { 'm.in_reply_to': { event_id: root.id } },
    })
    break
  case 'edit':
    await send({
      ...text('* Shift on Saturday?'),
      'm.new_content': text('Shift on Saturday?'),
      'm.relates_to': { rel_type: 'm.replace', event_id: root.id },
    })
    break
  case 'review':
    assert.equal(root.text, 'Shift on Saturday?')
    assert.equal(rows[1].metadata.review, 'needs_review')
    await send(reconfirmationFor(rows, [rows[1].id]), RECONFIRM)
    break
  case 'history':
    assert.equal(root.revisions[0].text, 'Coffee?')
    assert.equal(rows[1].metadata.review, 'reconfirmed')
    console.log(JSON.stringify(chunk.map((e) => e.event_id).sort()))
    break
  default:
    throw new Error('Unknown exercise')
}
