import { randomBytes } from 'node:crypto'

// Serialize room creation per app. A failed job must not poison the next one.
export function workspaceSource(create, prepare = false) {
  let tail = Promise.resolve()
  function enqueue(job) {
    const result = tail.then(() => job())
    tail = result.catch(() => undefined)
    return result
  }

  let spare
  function replenish() {
    if (prepare && !spare) spare = enqueue(create).catch(() => undefined)
  }
  replenish()

  return async function take(archive) {
    if (archive !== undefined) return enqueue(() => create(archive))

    // Claim before awaiting so concurrent visitors cannot receive the same link.
    const claimed = spare
    spare = undefined
    const workspace = await enqueue(async () => {
      const ready = await claimed
      return ready?.rooms[0].expires >= Date.now() + 23 * 3600000 ? ready : create()
    })
    replenish()
    return workspace
  }
}

// A cold sample can take longer than the public proxy's request timeout.
// The caller opts in, receives an opaque capability, then checks the same
// job. Polls never queue work or repeat an import.
export function workspaceJobs() {
  const jobs = new Map()
  const unavailable = (status) =>
    Response.json(
      { error: 'Request unavailable' },
      { status, headers: { 'cache-control': 'no-store' } },
    )
  const waiting = (pending) =>
    Response.json(
      { pending },
      {
        status: 202,
        headers: { 'retry-after': '2', 'cache-control': 'no-store' },
      },
    )
  return async function submit(action, data, start) {
    if (Object.hasOwn(data, 'pending')) {
      const { pending } = data
      if (typeof pending !== 'string' || Object.keys(data).length !== 1) return unavailable(400)
      const job = jobs.get(pending)
      if (!job || job.action !== action || job.expires <= Date.now()) return unavailable(404)
      if (!job.response) return waiting(pending)
      jobs.delete(pending)
      clearTimeout(job.timer)
      return job.response
    }

    if (jobs.size >= 48) return unavailable(429)
    const result = start().catch(() => unavailable(503))
    let timer
    const response = await Promise.race([
      result,
      new Promise((resolve) => {
        timer = setTimeout(resolve, 4000)
      }),
    ])
    clearTimeout(timer)
    if (response) return response
    const pending = randomBytes(32).toString('base64url')
    const ttl = 5 * 60 * 1000
    const job = {
      action,
      expires: Date.now() + ttl,
      timer: setTimeout(() => jobs.delete(pending), ttl).unref(),
    }
    jobs.set(pending, job)
    result.then((response) => {
      job.response = response
    })
    return waiting(pending)
  }
}
