import { isInsufficientDiskSpace } from './client-protocol.js'
import { createReadStream } from 'node:fs'
import { stat, writeFile } from 'node:fs/promises'
import { normalizeImage } from './normalize-image.js'
import { MovieLimit } from '../compression/movie-source.js'
import { defaultVideoSettings, normalizeVideo, videoOutput, type VideoSettings } from './normalize-video.js'
import { maxImageBytes, maxVideoBytes, savesEnough } from '../compression/policy.js'
import type { Asset } from '../compression/validate.js'
import { videoTimeoutMs } from '../compression/video-policy.js'
import type { CompressionEngine, CompressionEngineOptions, CompressionEngineResult } from './engine.js'
import type { SkipDetail } from '../compression/skip.js'

export function normalizationFailureDetail(error: unknown): SkipDetail {
  if (isInsufficientDiskSpace(error)) return 'INSUFFICIENT_DISK_SPACE'
  if (error instanceof MovieLimit) return 'VIDEO_DURATION'
  if (typeof error === 'object' && error !== null && 'code' in error) {
    switch (error.code) {
      case 'INVALID_CONTAINER':
      case 'RECOVERY_FAILED':
      case 'DECODE_FAILED':
      case 'RESOURCE_LIMIT_EXCEEDED':
        return error.code
    }
  }
  return 'NORMALIZATION_FAILED'
}

export async function localAsset(path: string, mimeType: string): Promise<Asset> {
  const { size } = await stat(path, { bigint: true })
  return { size, mimeType, open: (start, end) => Promise.resolve(createReadStream(path, { start: Number(start), end: Number(end) })) }
}

async function convertMovie(source: Asset, options: CompressionEngineOptions & { settings: VideoSettings }): Promise<CompressionEngineResult> {
  await normalizeVideo(source, options)
  const { mime } = videoOutput(options.settings.encoder)
  const candidate = await localAsset(options.output, mime)
  if (!savesEnough(source.size, candidate.size)) return 'insufficient'
  return { normalized: mime }
}

async function convertImage(source: Asset, { output, signal }: CompressionEngineOptions): Promise<CompressionEngineResult> {
  const { bytes, mime } = await normalizeImage(source, signal)
  if (!savesEnough(source.size, BigInt(bytes.length))) return 'insufficient'
  await writeFile(output, bytes, { flag: 'wx', mode: 0o600, signal })
  return { normalized: mime }
}

// WHY: Choose one encoder before producing bytes. The savings check never triggers another encode.
export function bestEffort(kind: 'image' | 'video', settings: VideoSettings = defaultVideoSettings): CompressionEngine {
  const limit = kind === 'image' ? maxImageBytes : maxVideoBytes
  const convert = kind === 'image' ? convertImage : convertMovie
  return async (input, options) => {
    options.signal.throwIfAborted()
    const source = await localAsset(input, `${kind}/unknown`)
    if (source.size > limit) return 'unsupported'
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(videoTimeoutMs)])
    try {
      return await convert(source, { ...options, signal, settings })
    } catch (error) {
      signal.throwIfAborted()
      options.onSkip?.(normalizationFailureDetail(error))
      return 'unsupported'
    }
  }
}
