import { parentPort, workerData } from 'node:worker_threads'
import { JPG } from 'image-size/types/jpg'
import { PNG } from 'image-size/types/png'
import { View } from 'image-size/types/view'
import { WEBP } from 'image-size/types/webp'
import type { Thumbnail } from './thumbnail.js'

function animated(view: View) {
  if (view.is(12, 'VP8X')) return !!(view.u8(20) & 2)
  if (view.is(12, 'IHDR')) {
    // APNG's animation control chunk precedes the first compressed frame.
    for (let pos = 8; pos + 12 <= view.byteLength; pos += 12 + view.u32be(pos)) {
      if (view.is(pos + 4, 'acTL')) return true
      if (view.is(pos + 4, 'IDAT')) break
    }
  }
  return false
}

async function render(bytes: Uint8Array, mime: string): Promise<Thumbnail | null> {
  // Reject oversized raster headers before initializing the decoder. The
  // worker heap limit alone doesn't bound WASM's external pixel buffers.
  const format = mime === 'image/png' ? PNG : mime === 'image/jpeg' ? JPG : WEBP
  const view = View.from(bytes)
  if (!format.validate(view) || animated(view)) return null
  const size = format.calculate(view)
  if (
    size.width < 1 ||
    size.height < 1 ||
    size.width > 4096 ||
    size.height > 4096 ||
    size.width * size.height > 4_000_000
  )
    return null

  const { PhotonImage, resize, SamplingFilter } = await import('@cf-wasm/photon/node')
  using original = PhotonImage.new_from_byteslice(bytes)
  if (original.get_width() !== size.width || original.get_height() !== size.height) return null
  const scale = Math.min(1, 640 / size.width, 360 / size.height)
  const width = Math.max(1, Math.round(size.width * scale))
  const height = Math.max(1, Math.round(size.height * scale))
  using small = resize(original, width, height, SamplingFilter.Triangle)
  // Composite transparent logos on white. Re-encode only the new pixels,
  // dropping all original metadata and any attached payloads.
  const pixels = small.get_raw_pixels()
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3] / 255
    for (let j = i; j < i + 3; j++) pixels[j] = Math.round(255 + alpha * (pixels[j] - 255))
    pixels[i + 3] = 255
  }
  using opaque = new PhotonImage(pixels, width, height)
  const jpeg = opaque.get_bytes_jpeg(82)
  return jpeg.length <= 256 * 1024 ? { bytes: jpeg, type: 'image/jpeg', width, height } : null
}

parentPort?.postMessage(await render(workerData.bytes, workerData.mime).catch(() => null))
