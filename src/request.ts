import { MatrixError } from './errors.js'

const invalid = () => new MatrixError(400, 'M_BAD_JSON', 'A JSON object is required')
export async function payload(request: Request): Promise<Record<string, unknown>> {
  if (!request.body) return {}
  const chunks: Uint8Array[] = []
  let length = 0
  const reader = request.body.getReader()
  while (true) {
    const { done, value: chunk } = await reader.read()
    if (done) break
    length += chunk.length
    if (length > 65536) throw new MatrixError(413, 'M_TOO_LARGE', 'Body exceeds 64 KiB')
    chunks.push(chunk)
  }
  if (!length) return {}
  try {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    if (!data || Array.isArray(data) || typeof data !== 'object') throw invalid()
    return data
  } catch {
    throw invalid()
  }
}
