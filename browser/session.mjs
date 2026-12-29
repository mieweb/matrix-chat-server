export async function request(path, { body, token, signal } = {}) {
  const response = await fetch('/api/' + path, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    signal,
    headers: {
      ...(body && { 'content-type': 'application/json' }),
      ...(token && { authorization: 'Bearer ' + token }),
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    // The sync watcher retries fetch's TypeError without unmounting the draft.
    // Keep authorization failures terminal and preserve the status for callers.
    const { status } = response
    const Failure = status === 429 || status >= 500 ? TypeError : Error
    throw Object.assign(new Failure('Session request failed'), { status })
  }
  return response.json()
}

// Renew the short-lived Matrix device token without remounting the composer or
// replacing the revision references captured when the user started typing.
export function withRenewal(initial, onExpired) {
  const deadline = (ttl) => Date.now() + ttl - Math.min(30_000, ttl / 4)
  let expiry = deadline(initial.expires_in_ms)
  let token = initial.access_token
  let renewing
  async function renew() {
    const session = await request('session', { body: {}, token: initial.credential })
    if (session.user_id !== initial.user_id) throw new Error('Account changed')
    expiry = deadline(session.expires_in_ms)
    token = session.access_token
    return token
  }
  async function getToken() {
    if (Date.now() < expiry) return token
    renewing ??= renew()
      .catch((error) => {
        if (error.status === 401) onExpired?.()
        throw error
      })
      .finally(() => {
        renewing = undefined
      })
    return renewing
  }
  return {
    ...initial,
    getToken,
    async authorized(send) {
      const used = await getToken()
      try {
        return await send(used)
      } catch (error) {
        if (error.status !== 401) throw error
        // A long poll can outlive its token. Reuse a concurrent refresh and
        // retry once, keeping the same transaction ID for a write.
        if (token === used) expiry = 0
        return send(await getToken())
      }
    },
  }
}
