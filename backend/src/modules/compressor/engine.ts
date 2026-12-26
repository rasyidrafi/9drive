export type CompressionEngineResult = 'encoded' | 'unsupported' | 'insufficient'
export type CompressionEngineOptions = { output: string; signal: AbortSignal }
export type CompressionEngine = (
  input: string,
  options: CompressionEngineOptions,
) => Promise<CompressionEngineResult>
