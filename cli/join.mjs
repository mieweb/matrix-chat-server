import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { UserError } from './profile.mjs'
import { ownerCommand } from './terminal.mjs'

const prefix = 'mxchat://join#'
const declined = () => new UserError('Invitation cancelled. No room access granted.')

async function until(deadline, check, signal, error) {
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    const result = await check()
    if (result) return result
    await delay(400, undefined, { signal })
  }
  throw new UserError(error)
}

// The exchange uses the same authenticated loopback channel whether this
// invocation owns the server or attaches to one already using the profile.
export async function joinRoom(running, action, room, signal) {
  // Keep stdin flowing across network waits. Only an active prompt may
  // consume input, never an approval pasted before the fingerprint appears.
  process.stdin.resume()
  try {
    await exchange(running, action, room, signal)
  } finally {
    process.stdin.pause()
  }
}

async function exchange(running, action, room, signal) {
  const command = (action, fields) => ownerCommand(running, action, fields)
  const peer = async (action, fields) => JSON.parse(await command(action, fields))
  if ((await command('attached')) !== 'yes') {
    console.log(await command('attach'))
    await until(
      Date.now() + 120000,
      async () => (await command('attached')) === 'yes',
      signal,
      'Terminal code expired. Start again to get a new code.',
    )
  }

  // Read one response at a time. A pasted invitation cannot also answer
  // subsequent consent prompts. TTY mode accepts long offers on macOS.
  async function read(prompt, expires) {
    signal.throwIfAborted()
    if (process.stdin.readableEnded || process.stdin.destroyed) throw declined()
    const lines = createInterface({
      input: process.stdin,
      terminal: !!process.stdin.isTTY,
      output: expires ? process.stderr : undefined,
    })
    const close = () => lines.close()
    // Reject a pasted batch before readline can strip terminal escape codes
    // or hand us its first line as an apparently valid approval.
    let pasted = false
    const check = (chunk) => {
      if (/\x1b|[\r\n][\s\S]/.test(chunk.toString().replaceAll('\r\n', '\n'))) {
        pasted = true
        close()
      }
    }
    if (expires) process.stdin.prependListener('data', check)
    signal.addEventListener('abort', close)
    lines.on('SIGINT', close)
    const timeout = expires && setTimeout(close, Math.max(0, expires - Date.now()))
    try {
      process.stderr.write(prompt + '\n')
      for await (const line of lines) {
        if (pasted || signal.aborted || line.length > 16400) throw declined()
        return line.trim()
      }
      throw declined()
    } finally {
      signal.removeEventListener('abort', close)
      if (timeout) clearTimeout(timeout)
      process.stdin.off('data', check)
      close()
      // readline pauses its input on close, including after the first line.
      process.stdin.resume()
    }
  }

  let draft
  try {
    if (action === 'invite') {
      draft = await peer('invite', { room })
      console.log('Shared room  #' + draft.roomName + '  ' + draft.roomId)
      console.log(
        'This guest will keep the full room history and sync directly with other members. Share the next line privately. It expires in five minutes.',
      )
      console.log('Invitation  ' + prefix + draft.code)
      draft = await until(
        draft.expires,
        async () => {
          const status = await peer('status')
          if (status.invitation !== draft.invitation) throw declined()
          return status.state === 'confirm' && status
        },
        signal,
        'Invitation expired. Run mxchat invite again.',
      )
    } else {
      const invitation = (await read('Paste invitation:')).replace(/^Invitation\s+/, '')
      if (!invitation.startsWith(prefix))
        throw new UserError(
          'Expected a signed mxchat invitation. Browser guest links cannot grant a server a copy.',
        )
      draft = await peer('join', { input: invitation.slice(prefix.length) })
    }
    console.log('Room  #' + draft.roomName + '  ' + draft.roomId)
    console.log('Peer  ' + draft.peerName + '  ' + draft.member + '  ' + draft.endpoint)
    if (action === 'join') {
      if (
        (await read(
          'Type send to share your name, server address and public keys with this host.',
          draft.expires,
        )) !== 'send'
      )
        throw declined()
      if (
        draft.introductions &&
        (await read(
          'Allow this room’s owner to share your server address and identity with members, introduce future members and enable direct sync in this room? Type allow to opt in.',
          draft.expires,
        )) !== 'allow'
      )
        throw declined()
      await peer('send-answer', { input: draft.fingerprint, introductions: draft.introductions })
    }
    console.log('Fingerprint  ' + draft.fingerprint)
    if (
      (await read(
        'Compare all eight groups in person or on a trusted call. Both servers retain the shared history. Type yes only if they match.',
        draft.expires,
      )) !== 'yes'
    )
      throw declined()
    const { roomId, fingerprint } = draft
    await peer('approve', { input: draft.fingerprint })
    draft = undefined
    console.log('Waiting for both approvals and signed room membership…')
    await until(
      Date.now() + 5 * 60_000,
      async () => {
        const status = await peer('status', { selected: fingerprint })
        if (status.roomId !== roomId || status.state === 'removed')
          throw new UserError('Invitation expired or withdrawn.')
        return status.state === 'linked'
      },
      signal,
      'Membership is still pending. Check the network and run mxchat status.',
    )
    console.log('Linked  ' + roomId)
  } finally {
    if (draft) await command('decline', { invitation: draft.invitation }).catch(() => {})
  }
}
