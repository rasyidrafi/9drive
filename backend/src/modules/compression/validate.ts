import { maxVideoBytes, savesEnough } from './policy.js'
import type { Readable } from 'node:stream'
import { validateImage } from './validate-image.js'
import { validateVideo } from './validate-video.js'
import { check, unsafe } from './validate-io.js'

/** open() reads the inclusive range from the same immutable provider version. */
export interface Asset {
  size: bigint
  mimeType: string
  open: (start: bigint, end: bigint) => Promise<Readable>
}

// One active validation per process. Reject rather than enqueue unbounded work.
// The caller must retry later, with the same fenced immutable provider versions.
let busy = false

/**
 * Independently check bytes, decoding, structure and supported characteristics.
 * This is intentionally fail-closed: unsupported formats/features are rejected,
 * not published. The caller must enforce ownership/version/ETag fencing before
 * and after this call; an Asset must read one immutable provider version.
 */
export async function validate(source: Asset, output: Asset, sha256: string, signal: AbortSignal): Promise<void> {
  check(signal)
  if (busy || typeof source?.size !== 'bigint' || typeof output?.size !== 'bigint' ||
      source.size <= 0n || output.size <= 0n || source.size > maxVideoBytes || output.size > maxVideoBytes ||
      !savesEnough(source.size, output.size) || !/^[0-9a-f]{64}$/.test(sha256) ||
      typeof source.mimeType !== 'string' || typeof output.mimeType !== 'string' ||
      typeof source.open !== 'function' || typeof output.open !== 'function') unsafe()
  busy = true
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), 120_000)
  timer.unref()
  const combined = AbortSignal.any([signal, timeout.signal])
  try {
    if (source.mimeType.startsWith('image/')) await validateImage(source, output, sha256, combined)
    else if (['video/mp4', 'video/quicktime'].includes(source.mimeType) && output.mimeType === 'video/mp4') await validateVideo(source, output, sha256, combined)
    else unsafe()
    check(combined)
  } finally {
    clearTimeout(timer)
    busy = false
  }
}
