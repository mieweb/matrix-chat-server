import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const binary =
  process.env.MATRIX_CHAT_BINARY ||
  fileURLToPath(new URL('../cli/matrix-chat.mjs', import.meta.url))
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
  async function request(route, body, token, method = body ? 'POST' : 'GET') {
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
