import dns, { type LookupAddress } from 'node:dns'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { assertServerName } from '../server-name.js'

// Conservative subset of the IANA registries. The pilot does not need
// protocol anycast, transition services, documentation or multicast ranges.
function ranges(family: 'ipv4' | 'ipv6', subnets: string[]) {
  const list = new BlockList()
  for (const subnet of subnets) {
    const [address, bits] = subnet.split('/')
    list.addSubnet(address, Number(bits), family)
  }
  return (address: string) => list.check(address, family)
}

const local4 = ranges('ipv4', ['10.0.0.0/8', '127.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'])
const special4 = ranges('ipv4', [
  '0.0.0.0/8',
  '100.64.0.0/10',
  '168.63.129.16/32', // Azure platform services
  '169.254.0.0/16',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.31.196.0/24',
  '192.52.193.0/24',
  '192.88.99.0/24',
  '192.175.48.0/24',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
])
const local6 = ranges('ipv6', ['::1/128', 'fc00::/7'])
const global6 = ranges('ipv6', ['2000::/3'])
const special6 = ranges('ipv6', [
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '2620:4f:8000::/48',
  '3fff::/20',
])

function approved(address: string, pinned: boolean) {
  if (typeof address !== 'string' || address.includes('%')) return false
  const family = isIP(address)
  if (family === 4) return local4(address) ? pinned : !special4(address)
  if (family === 6) return local6(address) ? pinned : global6(address) && !special6(address)
  return false
}

const invalid = () => new Error('Invalid federation endpoint')

/** Check IP literals up front. Node skips the lookup callback for those URLs. */
export function federationEndpoint(origin: string, address?: string) {
  let endpoint: URL
  try {
    endpoint = new URL(origin)
  } catch {
    throw invalid()
  }
  // Reject alternate spellings normalized by URL, such as abbreviated IPv4,
  // dot segments, empty credentials, encoded host labels and stray delimiters.
  if (
    typeof origin !== 'string' ||
    endpoint.protocol !== 'https:' ||
    endpoint.port === '0' ||
    origin.replace(/\/$/, '').replace(/:443$/, '') !== endpoint.origin
  )
    throw invalid()
  const host = endpoint.hostname.replace(/^\[|\]$/g, '')
  if (address !== undefined && !approved(address, true)) throw invalid()
  if (isIP(host)) {
    if (address !== undefined ? host !== address : !approved(host, false)) throw invalid()
  } else {
    assertServerName(host)
    if (
      address === undefined &&
      (!host.includes('.') || /\.(localhost|local|internal|home\.arpa)$/.test(host))
    )
      throw invalid()
  }

  // Make this decision in the lookup consumed by the actual socket. A
  // separate preflight would allow DNS to change before the connection.
  const lookup: LookupFunction = (name, options, done) => {
    if (name !== host) return done(invalid(), '')
    const accept = (rows: LookupAddress[]) => {
      if (options.all) done(null, rows)
      else done(null, rows[0].address, rows[0].family)
    }
    if (address !== undefined) {
      process.nextTick(accept, [{ address, family: isIP(address) }])
      return
    }
    dns.lookup(host, { all: true }, (error, rows) => {
      if (
        error ||
        !rows.length ||
        rows.some((r) => isIP(r.address) !== r.family || !approved(r.address, false))
      )
        return done(invalid(), '')
      accept(rows)
    })
  }
  return { endpoint, lookup }
}
