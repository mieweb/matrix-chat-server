/** Read-only startup information for local clients. The host owns account settings. */
export async function clientSetup(
  method: string,
  path: string[],
  mayPreview: () => Promise<boolean>,
) {
  if (method !== 'GET') return
  if (path.length === 1 && path[0] === 'capabilities') {
    return {
      capabilities: {
        'm.preview_url': { enabled: await mayPreview() },
        'm.change_password': { enabled: false },
        'm.set_displayname': { enabled: false },
        'm.set_avatar_url': { enabled: false },
        'm.3pid_changes': { enabled: false },
        'm.get_login_token': { enabled: false },
        'm.room_versions': { default: '12', available: { 12: 'unstable' } },
      },
    }
  }
  if (path.length === 2 && path[0] === 'pushrules' && path[1] === '') {
    // The host's private review outbox is independent of Matrix push rules.
    return { global: { override: [], content: [], room: [], sender: [], underride: [] } }
  }
}
