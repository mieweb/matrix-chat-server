/** Each successful conditional write increments the version. Zero means absent. */
export interface Storage {
  read(key: string): Promise<{ version: number; data: string } | undefined>
  compareAndSwap(key: string, expectedVersion: number, data: string): Promise<boolean>
}

export function createMemoryStorage(): Storage {
  const rows = new Map<string, { version: number; data: string }>()
  return {
    async read(key) {
      const row = rows.get(key)
      return row && { ...row }
    },
    async compareAndSwap(key, expected, data) {
      if ((rows.get(key)?.version ?? 0) !== expected) return false
      rows.set(key, { version: expected + 1, data })
      return true
    },
  }
}
