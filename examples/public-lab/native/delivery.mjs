// Preserve an index of live workspaces so a process restart also resumes
// a committed send whose client never received the HTTP acknowledgement.
export function delivery(storage, runtime, destinations, paused = () => false) {
  const key = 'native/active'
  const workers = new Map()
  let closed = false
  const recovery = new Set()
  async function register(scope, expires) {
    for (let attempt = 0; attempt < 16; attempt++) {
      const row = await storage.read(key)
      const entries = JSON.parse(row?.data ?? '[]').filter((item) => item.expires > Date.now())
      if (entries.some((item) => item.scope === scope)) return
      if (entries.length >= 2048) throw Object.assign(Error('Lab full'), { status: 429 })
      entries.push({ scope, expires })
      if (await storage.compareAndSwap(key, row?.version ?? 0, JSON.stringify(entries))) return
    }
    throw Error('Concurrent registration')
  }
  function schedule(scope, expires) {
    for (const destination of destinations) {
      const id = scope + '/' + destination
      const current = workers.get(id)
      if (current) {
        current.again = true
        continue
      }
      const task = { again: false }
      workers.set(id, task)
      async function drain(retry = 0) {
        if (closed || Date.now() >= expires) return workers.delete(id)
        // Leave transactions in the durable queue until this workspace's
        // link recovers. Checking the switch does not touch the database.
        if (paused(scope, destination)) {
          task.timer = setTimeout(drain, 500).unref()
          return
        }
        task.again = false
        try {
          const chat = runtime(scope, expires)
          const { full } = await chat.federation.flushBatch(destination)
          if (!task.again && !full) return workers.delete(id)
          task.timer = setTimeout(drain, 5).unref()
        } catch {
          // One unavailable peer must not block the two healthy peers.
          const wait = Math.min(10000, 150 * 2 ** Math.min(retry, 7))
          if (!closed) task.timer = setTimeout(() => drain(retry + 1), wait).unref()
        }
      }
      task.timer = setTimeout(drain, 0).unref()
    }
  }
  async function resume() {
    const row = await storage.read(key)
    const active = JSON.parse(row?.data ?? '[]').filter((item) => item.expires > Date.now())
    if (!active.length) return
    // Check for work once per workspace before starting both destination
    // workers. Wait for the reads so a slow store cannot accumulate batches.
    async function inspect({ scope, expires }) {
      if (closed || expires <= Date.now()) return
      try {
        if ((await runtime(scope, expires).federation.pending()) === 0) return
      } catch {
        // An unreadable queue may still contain work. Use normal retries.
      }
      if (closed || expires <= Date.now()) return
      schedule(scope, expires)
      // A dead sender can still own a 30-second lease. The first flush may
      // return zero even though pending() observed that transaction.
      later(() => schedule(scope, expires), 31000)
    }
    function later(run, ms) {
      const timer = setTimeout(() => {
        recovery.delete(timer)
        run()
      }, ms).unref()
      recovery.add(timer)
    }
    async function sweep(index) {
      const batch = active.slice(index, index + 2)
      await Promise.all(batch.map(inspect))
      const next = index + batch.length
      if (!closed && next < active.length) later(() => sweep(next), 250)
    }
    void sweep(0)
  }
  function close() {
    closed = true
    for (const timer of recovery) clearTimeout(timer)
    recovery.clear()
    for (const task of workers.values()) clearTimeout(task.timer)
    workers.clear()
  }
  return { register, schedule, resume, close }
}
