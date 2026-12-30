import { sourceHeader } from './source-header.js'
import { workerCapacityCode } from '../workers/capacity.js'
import { createReadStream } from 'node:fs'
import { lstat, writeFile } from 'node:fs/promises'
import { normalizeImage } from './normalize-image.js'
import { MovieLimit } from '../compression/movie-source.js'
import { defaultVideoSettings, normalizeVideo, videoOutput, type VideoSettings } from './normalize-video.js'
import { maxImageInputBytes, maxVideoBytes, savesEnough } from '../compression/policy.js'
import type { Asset } from '../compression/validate.js'
import { videoTimeoutMs } from '../compression/video-policy.js'
import type { CompressionEngine, CompressionEngineOptions, CompressionEngineResult } from './engine.js'
import type { SkipDetail } from '../compression/skip.js'

export function normalizationFailureDetail(error: unknown): SkipDetail {
  const capacity = workerCapacityCode(error)
  if (capacity) return capacity
  if (error instanceof MovieLimit) return 'VIDEO_DURATION'
  return normalizationErrorCode(error)
}

function normalizationErrorCode(error: unknown): SkipDetail {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    switch (error.code) {
      case 'INVALID_CONTAINER':
      case 'DECODE_FAILED':
      case 'RESOURCE_LIMIT_EXCEEDED':
        return error.code
    }
  }
  return 'NORMALIZATION_FAILED'
}

export async function localAsset(path: string, mimeType: string): Promise<Asset> {
  const info = await lstat(path, { bigint: true })
  if (!info.isFile()) throw new Error('Missing worker file')
  return { size: info.size, mimeType, scratchPath: path, open: (start, end) => Promise.resolve(createReadStream(path, { start: Number(start), end: Number(end) })) }
}

async function convertMovie(source: Asset, options: CompressionEngineOptions & { settings: VideoSettings }): Promise<CompressionEngineResult> {
  await normalizeVideo(source, { ...options, settings: options.higherQuality ? qualityRetry(options.settings) : options.settings })
  const { mime } = videoOutput(options.settings.encoder)
  const candidate = await localAsset(options.output, mime)
  if (!savesEnough(source.size, candidate.size)) return 'insufficient'
  return { normalized: mime }
}

async function convertImage(source: Asset, { output, signal }: CompressionEngineOptions): Promise<CompressionEngineResult> {
  const { bytes, mime } = await normalizeImage(source, signal)
  if (!bytes || !savesEnough(source.size, BigInt(bytes.length))) return 'insufficient'
  await writeFile(output, bytes, { flag: 'wx', mode: 0o600, signal })
  return { normalized: mime }
}

const mp4RetryCrf = 18
const av1RetryCrf = 24

function qualityRetry(settings: VideoSettings) {
  const limit = videoOutput(settings.encoder).mime === 'video/mp4' ? mp4RetryCrf : av1RetryCrf
  return { ...settings, crf: Math.min(settings.crf, limit) }
}

// WHY: Retry a rejected quality measurement once with the same encoder and a smaller quantization step.
export function bestEffort(kind: 'image' | 'video', settings: VideoSettings = defaultVideoSettings): CompressionEngine {
  const limit = kind === 'image' ? maxImageInputBytes : maxVideoBytes
  const convert = kind === 'image' ? convertImage : convertMovie
  return async (input, options) => {
    options.signal.throwIfAborted()
    const source = await localAsset(input, `${kind}/unknown`)
    if (source.size > limit) return 'unsupported'
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(videoTimeoutMs)])
    try {
      const view = await sourceHeader(source, signal)
      if (view !== source) options.onRemux?.(0)
      return await convert(view, { ...options, signal, settings })
    } catch (error) {
      signal.throwIfAborted()
      options.onSkip?.(normalizationFailureDetail(error))
      return 'unsupported'
    }
  }
}
