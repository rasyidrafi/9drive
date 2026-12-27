import type { OutputMime } from '../compression/policy.js'
import type { SkipDetail } from '../compression/skip.js'

export type CompressionEngineResult = 'encoded' | { normalized: OutputMime } | 'unsupported' | 'insufficient'
export type CompressionEngineOptions = { output: string; signal: AbortSignal; onSkip?: (detail: SkipDetail) => void }
export type CompressionEngine = (
  input: string,
  options: CompressionEngineOptions,
) => Promise<CompressionEngineResult>
