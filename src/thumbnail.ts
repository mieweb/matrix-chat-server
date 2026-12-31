import { Worker } from 'node:worker_threads'

export const acceptedImageTypes: readonly string[] = ['image/jpeg', 'image/png', 'image/webp']
export const maxImageBytes = 2 * 1024 * 1024

export interface Thumbnail {
  bytes: Uint8Array
  type: 'image/jpeg'
  width: number
  height: number
}

// A short-lived worker lets us interrupt synchronous WASM and reclaim its
// linear memory. Share the cap across homeservers hosted in this process.
let active = 0
export async function thumbnail(
  bytes: Uint8Array,
  mime: string,
  signal: AbortSignal,
): Promise<Thumbnail | null> {
  if (
    signal.aborted ||
    active >= 2 ||
    !bytes.length ||
    bytes.length > maxImageBytes ||
    !acceptedImageTypes.includes(mime)
  )
    return null
  active++
  try {
    const input = Uint8Array.from(bytes)
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(2000)])
    const decoder = new Worker(new URL('./thumbnail-worker.js', import.meta.url), {
      workerData: { bytes: input, mime },
      transferList: [input.buffer],
      execArgv: [],
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8 },
    })
    return await new Promise<Thumbnail | null>((resolve) => {
      const stop = () => resolve(null)
      decoder.once('message', resolve)
      decoder.once('error', stop)
      decoder.once('exit', () => {
        deadline.removeEventListener('abort', stop)
        stop()
      })
      deadline.addEventListener('abort', stop, { once: true })
    }).finally(() => decoder.terminate())
  } catch {
    return null
  } finally {
    active--
  }
}
