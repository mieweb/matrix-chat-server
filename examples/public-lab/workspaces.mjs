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
