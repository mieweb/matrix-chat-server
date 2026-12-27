// A deliberately narrow server-name profile for explicitly provisioned DNS and IPv4 peers.
export function assertServerName(serverName: string): void {
  if (typeof serverName !== 'string') throw new Error('Invalid server name')
  const [host, port, ...extra] = serverName.split(':')
  if (
    !host ||
    host.length > 253 ||
    extra.length ||
    host.split('.').some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) ||
    (port !== undefined && (!/^[1-9]\d{0,4}$/.test(port) || +port > 65535))
  )
    throw new Error('Invalid server name')
}
