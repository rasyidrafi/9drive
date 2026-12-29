import type { OutputMime } from '../compression/policy.js'
import type { SkipDetail } from '../compression/skip.js'
import type { EncodeProgress } from './video-progress.js'

export type CompressionEngineResult = 'encoded' | { normalized: OutputMime } | 'unsupported' | 'insufficient'
export type CompressionEngineOptions = {
  output: string; signal: AbortSignal; onSkip?: (detail: SkipDetail) => void
  onProgress?: (value: EncodeProgress | undefined) => void
  higherQuality?: boolean
  onRemux?: (bytes: number) => void
}
export type CompressionEngine = (
  input: string,
  options: CompressionEngineOptions,
) => Promise<CompressionEngineResult>
