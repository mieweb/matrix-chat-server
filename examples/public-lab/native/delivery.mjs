// Preserve an index of live workspaces so a process restart also resumes
// a committed send whose client never received the HTTP acknowledgement.
export function delivery(storage, runtime, destinations) {
  const key = 'native/active'
  const workers = new Map()
  let closed = false
  let recovery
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
        task.again = false
        try {
          const chat = runtime(scope, expires)
          const count = await chat.federation.flush(destination)
          if (!task.again && count < 50) return workers.delete(id)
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
    const active = JSON.parse(row?.data ?? '[]')
    function sweep() {
      for (const { scope, expires } of active) {
        if (expires > Date.now()) schedule(scope, expires)
      }
    }
    sweep()
    // On immediate restart a dead sender can still own the 30-second FIFO
    // lease. A zero count is indistinguishable from an empty queue.
    if (active.length) recovery = setTimeout(sweep, 31000).unref()
  }
  function close() {
    closed = true
    clearTimeout(recovery)
    for (const task of workers.values()) clearTimeout(task.timer)
    workers.clear()
  }
  return { register, schedule, resume, close }
}
