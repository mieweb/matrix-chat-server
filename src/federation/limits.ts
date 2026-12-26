import { MatrixError } from '../errors.js'

type Operation = 'transaction' | 'profile' | 'history' | 'membership'

export interface FederationLimits {
  /** Per authenticated origin. The two public routes share a separate budget. */
  requestsPerMinute?: number
  /** Maximum concurrent requests against each budget, including host checks. */
  concurrency?: number
  /** Optional additional shared quota. Only a verified partner can invoke it. */
  allow?: (origin: string, operation: Operation) => boolean | Promise<boolean>
}

const limited = () => new MatrixError(429, 'M_LIMIT_EXCEEDED', 'Federation request limit reached')

// One process-local token bucket per configured peer and one shared public
// bucket. Never allocate state or charge a peer based on an unverified claim.
export function requestLimits(options: FederationLimits = {}) {
  if (
    !options ||
    typeof options !== 'object' ||
    Array.isArray(options) ||
    Object.keys(options).some((key) => !['requestsPerMinute', 'concurrency', 'allow'].includes(key))
  )
    throw new Error('Invalid federation limits')
  const { requestsPerMinute = 600, concurrency = 16, allow } = options
  if (
    !Number.isSafeInteger(requestsPerMinute) ||
    requestsPerMinute < 1 ||
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    (allow !== undefined && typeof allow !== 'function')
  )
    throw new Error('Invalid federation limits')

  function bucket() {
    let active = 0
    let credits = requestsPerMinute
    let updated = performance.now()
    return async function run<T>(work: () => Promise<T>) {
      const now = performance.now()
      credits = Math.min(requestsPerMinute, credits + ((now - updated) / 60000) * requestsPerMinute)
      updated = now
      if (credits < 1 || active >= concurrency) throw limited()
      credits--
      active++
      try {
        return await work()
      } finally {
        active--
      }
    }
  }

  const partners = new Map<string, ReturnType<typeof bucket>>()
  return {
    public: bucket(),
    signed<T>(origin: string, operation: Operation, work: () => Promise<T>) {
      let run = partners.get(origin)
      if (!run) {
        run = bucket()
        partners.set(origin, run)
      }
      return run(async () => {
        if (allow) {
          let admitted
          try {
            admitted = await allow(origin, operation)
          } catch {
            // A host quota service error can include credentials or query data.
            throw new MatrixError(503, 'M_UNKNOWN', 'Federation quota unavailable')
          }
          if (admitted !== true) throw limited()
        }
        return work()
      })
    },
  }
}
