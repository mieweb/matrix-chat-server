import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const binary =
  process.env.MATRIX_CHAT_BINARY || fileURLToPath(new URL('../cli/mxchat.mjs', import.meta.url))
export function folder(t) {
  const path = mkdtempSync(join(tmpdir(), 'chat-test-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
export function start(t, ...flags) {
  return startWithEnv(t, {}, ...flags)
}
export async function startWithEnv(t, env, ...flags) {
  const child = spawn(process.execPath, [binary, '--no-open', ...flags], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const done = once(child, 'exit')
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await done
  }
  t.after(stop)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Startup timeout')), 15000)
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    child.stdout.on('data', (chunk) => {
      output += chunk
      if (output.includes('Data      ')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.once('exit', () => {
      clearTimeout(timer)
      reject(new Error(output))
    })
  })
  const origin = /^Room URL  (http:\/\/127\.0\.0\.1:\d+)\//m.exec(output)[1]
  const path = /^Data      (.+)$/m.exec(output)[1]
  const request = requester(origin)
  return {
    path,
    origin,
    get output() {
      return output
    },
    stop,
    request,
    session: (body, token) => request('/api/session', body, token),
  }
}

function requester(origin) {
  return async function request(route, body, token, method = body ? 'POST' : 'GET') {
    const response = await fetch(origin + route, {
      method,
      headers: {
        origin,
        'content-type': 'application/json',
        ...(token && { authorization: 'Bearer ' + token }),
      },
      body: JSON.stringify(body),
    })
    return { status: response.status, ...(await response.json()) }
  }
}

// Keep the transcript private. Signed offers and attachment codes must never
// appear in a failing assertion, a command argument or the runner's logs.
export async function interactive(t, action, ...args) {
  const child = spawn(process.execPath, [binary, action, ...args, '--no-open'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const session = prompts(child, action)
  t.after(session.stop)
  const origin = (await session.wait(/^Room URL  (http:\/\/127\.0\.0\.1:\d+)\//m))[1]
  return { ...session, origin, request: requester(origin) }
}

export function prompts(child, action) {
  let output = ''
  const done = once(child, 'exit')
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', (chunk) => {
      output += chunk
    })
  }
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await done
  }
  async function wait(regex) {
    const until = Date.now() + 25000
    while (Date.now() < until) {
      const match = regex.exec(output)
      if (match) return match
      if (child.exitCode !== null || child.signalCode !== null) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(action + ' did not reach ' + regex.source)
  }
  return {
    wait,
    write: (text) => child.stdin.write(text + '\n'),
    stop,
    done,
  }
}

export async function acceptInvitation(host, guest, offer) {
  await guest.wait(/Paste invitation:/)
  guest.write(offer)
  await guest.wait(/Type send/)
  guest.write('send')
  await guest.wait(/Type allow/)
  guest.write('allow')
  const fingerprint = /Fingerprint\s+([a-f0-9]{4}(?:-[a-f0-9]{4}){7})/
  const a = await host.wait(fingerprint)
  const b = await guest.wait(fingerprint)
  if (a[1] !== b[1]) throw new Error('Pairing fingerprints differ')
  for (const cli of [guest, host]) {
    await cli.wait(/Type yes only/)
    cli.write('yes')
  }
  const linked = /Linked\s+(!\S+)\r?\n/
  const id = (await host.wait(linked))[1]
  if (id !== (await guest.wait(linked))[1]) throw new Error('Linked different rooms')
  return id
}
