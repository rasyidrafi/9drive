import { validateNormalized } from './validate-normalized.js'
import { videoTimeoutMs } from './video-policy.js'
import { maxVideoBytes, savesEnough } from './policy.js'
import type { Readable } from 'node:stream'
import { validateImage } from './validate-image.js'
import { validateVideo } from './validate-video.js'
import { check, unsafe } from './validate-io.js'

// DESIGN: open() reads the inclusive range from the same immutable provider version.
export type Asset = {
  size: bigint
  mimeType: string
  open: (start: bigint, end: bigint) => Promise<Readable>
}

const EMPTY_BYTES = 0n
const VALIDATION_TIMEOUT_MS = 120_000
const VIDEO_VALIDATION_TIMEOUT_MS = videoTimeoutMs
// WHY: Reject concurrent validation rather than enqueue unbounded work.
let busy = false

type ValidationOptions = { normalized?: boolean; source: Asset; output: Asset; expectedHash: string; signal: AbortSignal }

function isSupportedAsset(value: unknown): value is Asset {
  if (typeof value !== 'object' || value === null) return false
  const { size, mimeType, open } = value as Partial<Asset>
  return typeof size === 'bigint' && size > EMPTY_BYTES && size <= maxVideoBytes &&
    typeof mimeType === 'string' && typeof open === 'function'
}

async function validateMedia(options: ValidationOptions): Promise<void> {
  const { source, output } = options
  if (source.mimeType.startsWith('image/')) await validateImage(options)
  else if (['video/mp4', 'video/quicktime'].includes(source.mimeType) && output.mimeType === 'video/mp4') await validateVideo(options)
  else unsafe()
}

// DESIGN: Callers fence ownership and provider versions before and after validation.
export async function validate({ source, output, expectedHash, signal, normalized }: ValidationOptions): Promise<void> {
  check(signal)
  if (busy || !isSupportedAsset(source) || !isSupportedAsset(output) ||
      !savesEnough(source.size, output.size) || !/^[0-9a-f]{64}$/.test(expectedHash)) unsafe()
  busy = true
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), source.mimeType.startsWith('video/') ? VIDEO_VALIDATION_TIMEOUT_MS : VALIDATION_TIMEOUT_MS)
  timer.unref()
  const combined = AbortSignal.any([signal, timeout.signal])
  try {
    const verify = normalized === true ? validateNormalized : validateMedia
    await verify({ source, output, expectedHash, signal: combined })
    check(combined)
  } finally {
    clearTimeout(timer)
    busy = false
  }
}
