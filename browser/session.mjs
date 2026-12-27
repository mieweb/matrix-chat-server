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
  if (!response.ok)
    throw Object.assign(new Error('Session request failed'), { status: response.status })
  return response.json()
}

// Renew the short-lived Matrix device token without remounting the composer or
// replacing the revision references captured when the user started typing.
export function withRenewal(initial) {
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
  return {
    ...initial,
    async getToken() {
      if (Date.now() < expiry) return token
      renewing ??= renew().finally(() => {
        renewing = undefined
      })
      return renewing
    },
  }
}
