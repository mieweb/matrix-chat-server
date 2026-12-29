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
    const lines = createInterface({
      input: process.stdin,
      terminal: !!process.stdin.isTTY,
      output: expires ? process.stderr : undefined,
    })
    const close = () => lines.close()
    signal.addEventListener('abort', close)
    lines.on('SIGINT', close)
    const timeout = expires && setTimeout(close, Math.max(0, expires - Date.now()))
    try {
      process.stderr.write(prompt + '\n')
      for await (const line of lines) {
        if (signal.aborted || line.length > 16400) throw declined()
        return line.trim()
      }
      throw declined()
    } finally {
      signal.removeEventListener('abort', close)
      if (timeout) clearTimeout(timeout)
      close()
    }
  }

  let draft
  try {
    if (action === 'invite') {
      draft = await peer('invite', { room })
      console.log('Shared room  #' + draft.roomName + '  ' + draft.roomId)
      console.log(
        'The other server will keep this room’s full history. Share the next line privately. It expires in five minutes.',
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
      await peer('send-answer', { input: draft.fingerprint })
    }
    console.log('Fingerprint  ' + draft.fingerprint)
    if (
      (await read(
        'Compare all eight groups in person or on a trusted call. Both servers retain the shared history. Type yes only if they match.',
        draft.expires,
      )) !== 'yes'
    )
      throw declined()
    const { roomId } = draft
    await peer('approve', { input: draft.fingerprint })
    draft = undefined
    console.log('Waiting for both approvals and signed room membership…')
    await until(
      Date.now() + 5 * 60_000,
      async () => {
        const status = await peer('status')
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
