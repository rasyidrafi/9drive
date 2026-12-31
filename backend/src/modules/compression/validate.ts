import { validateNormalized } from './validate-normalized.js'
import { videoTimeoutMs } from './video-policy.js'
import { maxVideoBytes, acceptsOutputSize } from './policy.js'
import type { Readable } from 'node:stream'
import { validateImage } from './validate-image.js'
import { validateVideo } from './validate-video.js'
import { check, unsafe } from './validate-io.js'

// DESIGN: open() reads the inclusive range from the same immutable provider version.
export type Asset = {
  size: bigint
  mimeType: string
  // WHY: Only a worker-owned immutable download can be decoded directly from its private file.
  scratchPath?: string
  open: (start: bigint, end: bigint) => Promise<Readable>
}

const EMPTY_BYTES = 0n
const VALIDATION_TIMEOUT_MS = 120_000
const VIDEO_VALIDATION_TIMEOUT_MS = videoTimeoutMs
// WHY: Serialize decoded validation so concurrent completions queue instead of failing.
let tail: Promise<void> = Promise.resolve()

function enqueue<T>(run: () => Promise<T>): Promise<T> {
  const result = tail.then(run, run)
  tail = result.then(() => undefined, () => undefined)
  return result
}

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
  if (!isSupportedAsset(source) || !isSupportedAsset(output)) unsafe()
  const video = source.mimeType.startsWith('video/')
  if (!acceptsOutputSize({ task: video ? 'video.compress' : 'image.compress', input: source.size, output: output.size }) || !/^[0-9a-f]{64}$/.test(expectedHash)) unsafe()
  await enqueue(async () => {
    check(signal)
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), video ? VIDEO_VALIDATION_TIMEOUT_MS : VALIDATION_TIMEOUT_MS)
    timer.unref()
    const combined = AbortSignal.any([signal, timeout.signal])
    try {
      const verify = normalized === true ? validateNormalized : validateMedia
      await verify({ source, output, expectedHash, signal: combined })
      check(combined)
    } finally {
      clearTimeout(timer)
    }
  })
}
