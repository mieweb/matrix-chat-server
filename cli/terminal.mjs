import { createInterface } from 'node:readline/promises'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { directory, digest, secret, UserError } from './profile.mjs'
import { CONTEXT, contextFor, projectTimeline } from '../dist/revisions.js'

const ttl = 5 * 60000
const expired = () => new UserError('Invitation expired, revoked or already used.', 403)
export function invitations(now = Date.now) {
  const pending = new Map()
  const reserved = new Set()
  function check(code) {
    if (typeof code !== 'string' || !/^[\w-]{43}$/.test(code)) throw expired()
    const id = digest(code).slice(0, 24)
    const until = pending.get(id)
    if (!until || until <= now() || reserved.has(id)) throw expired()
    return id
  }
  return {
    issue() {
      for (const [id, until] of pending) if (until <= now()) pending.delete(id)
      if (pending.size >= 64)
        throw new UserError('Revoke an outstanding invitation or wait for expiry.')
      const code = secret()
      const id = digest(code).slice(0, 24)
      pending.set(id, now() + ttl)
      return { code, id }
    },
    check,
    async redeem(code, setup) {
      const id = check(code)
      reserved.add(id)
      let session
      try {
        session = await setup()
      } finally {
        reserved.delete(id)
      }
      // Failed setup leaves the code available. Revocation and expiry still win.
      pending.delete(check(code))
      return session
    },
    revoke(id) {
      if (!pending.delete(id)) throw expired()
    },
  }
}

export function terminal(profile, host, options) {
  const file = join(profile.path, 'terminal.json')
  let challenge
  function remember(credential) {
    rmSync(file, { force: true })
    writeFileSync(file, JSON.stringify({ credential }), { flag: 'wx', mode: 0o600 })
  }
  function attach(code, credential) {
    if (!challenge || code !== challenge.code || challenge.until <= Date.now())
      throw new UserError('Invalid terminal code.', 403)
    challenge = undefined
    remember(host.copySession(credential))
  }
  async function command({ action, name, room, message, id, input }) {
    if (action === 'join') {
      if (!name) {
        challenge = { code: randomBytes(6).toString('hex'), until: Date.now() + 120000 }
        return (
          'In SuperChat on this computer, open Room members → Connect terminal. Enter this code within two minutes: ' +
          challenge.code
        )
      }
      const auth = await host.session({ name })
      remember(auth.credential)
      return 'Joined #' + auth.room.name + ' as ' + auth.user_id
    }
    let credential
    try {
      credential = JSON.parse(readFileSync(file, 'utf8')).credential
    } catch {
      throw new UserError('Run matrix-chat join first.')
    }
    const session = await host.session({}, credential)
    if (peerCommands.has(action)) {
      if (!options.pairing) throw new UserError('Enable --peer-only or --lan first.')
      const actor = session.people.find((p) => p.id === session.user_id)
      const result = await options.pairing.command(action, {
        userId: actor.id,
        name: actor.name,
        code: input,
        fingerprint: input,
      })
      return JSON.stringify(result, null, 2)
    }
    if (action === 'rooms') return session.rooms.map((r) => '#' + r.name + '  ' + r.id).join('\n')
    const target = room ? session.rooms.find((r) => r.id === room || r.name === room) : session.room
    if (!target) throw new UserError('Choose a room you have joined.')
    const token = session.access_token
    const people = await host.people(token, target.id)
    if (action === 'who')
      return 'Room members (not presence)\n' + people.map((p) => p.name + '  ' + p.id).join('\n')
    if (action === 'talk') {
      if (!message?.trim()) throw new UserError('Use matrix-chat talk "your message".')
      const base = 'rooms/' + encodeURIComponent(target.id)
      const events = []
      let from = '0'
      do {
        const page = await host.matrix(
          token,
          'GET',
          base + '/messages?dir=f&limit=100&from=' + encodeURIComponent(from),
        )
        events.push(...page.chunk)
        from = page.end
      } while (from)
      const rows = projectTimeline(target.id, events)
      const root = rows.find((row) => !row.metadata.replyTo)
      const result = await host.matrix(
        token,
        'PUT',
        base + '/send/m.room.message/' + crypto.randomUUID(),
        {
          msgtype: 'm.text',
          body: message,
          [CONTEXT]: root ? contextFor(rows, root.id) : [],
          ...(root && { 'm.relates_to': { 'm.in_reply_to': { event_id: root.id } } }),
        },
      )
      return 'Sent ' + result.event_id
    }
    if (action === 'share' || action === 'revoke') {
      if (!options.guestOrigin || target.id !== host.room.id)
        throw new UserError('Sharing requires --lan and the active local room.')
      if (action === 'revoke') {
        host.invites.revoke(id)
        return 'Invitation revoked.'
      }
      const grant = host.invites.issue()
      return (
        'One guest can read all earlier messages in #' +
        target.name +
        '. Expires in five minutes.\n' +
        options.guestOrigin +
        '/#invite=' +
        grant.code +
        '\nRevoke with matrix-chat revoke ' +
        grant.id
      )
    }
    throw new UserError('Unknown command.')
  }
  return { command, attach }
}

const peerCommands = new Set([
  'pair',
  'connect',
  'accept',
  'approve',
  'decline',
  'status',
  'retry',
  'pause',
  'resume',
  'remove',
  'disconnect',
])
async function paste(action) {
  const prompt =
    action === 'approve'
      ? 'Paste the matching fingerprint you compared on both devices: '
      : 'Paste pairing code: '
  const lines = createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal: !!process.stdin.isTTY,
  })
  try {
    if (process.stdin.isTTY) process.stderr.write(prompt)
    for await (const line of lines) {
      if (line.length > 16384) break
      return line.trim()
    }
    throw new UserError('Missing or invalid pairing input.')
  } finally {
    lines.close()
  }
}

export async function runCommand(action, args) {
  let parsed
  try {
    const text = { type: 'string' }
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { 'data-dir': text, name: text, room: text },
    })
  } catch {
    throw new UserError('Invalid command options.')
  }
  const { values, positionals } = parsed
  const needsInput = ['connect', 'accept', 'approve'].includes(action)
  if (needsInput && positionals.length)
    throw new UserError('Paste at the prompt to keep codes out of shell history.')
  const input = needsInput ? await paste(action) : undefined
  let running
  try {
    running = JSON.parse(readFileSync(join(directory(values['data-dir']), 'running.json'), 'utf8'))
  } catch {
    throw new UserError('Start matrix-chat for this profile first.')
  }
  if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(running.url))
    throw new UserError('Invalid local server address.')
  const response = await fetch(running.url + 'api/command', {
    method: 'POST',
    redirect: 'error',
    headers: {
      origin: new URL(running.url).origin,
      authorization: 'Bearer ' + running.owner,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      action,
      input,
      room: values.room,
      name: values.name,
      message: positionals.join(' '),
      id: positionals[0],
    }),
  }).catch(() => {
    throw new UserError('Local server unavailable. Check the profile and try again.')
  })
  const data = await response.json()
  if (!response.ok) throw new UserError(data.error)
  // Room/member labels are untrusted text, never terminal control sequences.
  console.log(data.output.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ''))
}
