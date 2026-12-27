import { mediaConfig } from '../../config/media.js'
import { encodeHeif } from '../compression/heif.js'
import { maxImageBytes, savesEnough } from '../compression/policy.js'
import { fork } from 'node:child_process'
import { access, mkdtemp, realpath, rename, rm, stat } from 'node:fs/promises'
import { constants, type BigIntStats } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { CompressionEngineOptions, CompressionEngineResult } from './engine.js'

// WHY: A killable process lets cancellation stop native libvips work.
const MAX_PROCESSING_MS = 120_000

function abortError(): Error {
  const error = new Error('Image compression cancelled')
  error.name = 'AbortError'
  return error
}

function assertActive(signal: AbortSignal): void {
  if (signal.aborted) throw abortError()
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

async function processorPath(): Promise<string> {
  const compiled = join(__dirname, 'image-processor.js')
  try {
    await access(compiled, constants.R_OK)
    return compiled
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
    return join(__dirname, 'image-processor.ts')
  }
}

type ProcessorResult = 'encoded' | 'IMAGE_STRUCTURE' | 'IMAGE_METADATA' | 'IMAGE_PIXELS' | 'IMAGE_ROUNDTRIP'

function parseProcessorMessage(message: unknown): ProcessorResult | Error | undefined {
  if (message === null || typeof message !== 'object') return undefined
  if ('result' in message) {
    const result = message.result
    if (result === 'encoded' || result === 'IMAGE_STRUCTURE' || result === 'IMAGE_METADATA' ||
        result === 'IMAGE_PIXELS' || result === 'IMAGE_ROUNDTRIP') return result
  }
  return parseProcessorError(message)
}

function parseProcessorError(message: object): Error | undefined {
  if (!('error' in message) || typeof message.error !== 'string' || message.error === '') return undefined
  const error: NodeJS.ErrnoException = new Error(message.error)
  if ('code' in message && typeof message.code === 'string' && message.code !== '') error.code = message.code
  return error
}

async function runProcessor(input: string, { dest: output, signal }: { dest: string; signal: AbortSignal }): Promise<ProcessorResult> {
  assertActive(signal)
  const script = await processorPath()
  assertActive(signal)
  return await new Promise((resolveResult, reject) => {
    const child = fork(script, [], {
      execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { PATH: mediaConfig.executablePath, UV_THREADPOOL_SIZE: '2', VIPS_CONCURRENCY: '1' },
    })
    let result: ProcessorResult | undefined
    let failure: Error | undefined
    const cancel = () => { failure = abortError(); child.kill('SIGKILL') }
    const timer = setTimeout(() => {
      failure = new Error('Image compression timed out')
      child.kill('SIGKILL')
    }, MAX_PROCESSING_MS)
    timer.unref()
    signal.addEventListener('abort', cancel, { once: true })
    child.on('message', (message: unknown) => {
      const response = parseProcessorMessage(message)
      if (response instanceof Error) failure = response
      else if (response !== undefined) result = response
    })
    child.once('error', (error) => { failure ??= error })
    // WHY: Close covers spawn errors and waits for the child before cleanup.
    child.once('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) failure = abortError()
      if (failure) reject(failure)
      else if (code !== 0 || !result) reject(new Error('Image processor exited unexpectedly'))
      else resolveResult(result)
    })
    if (signal.aborted) return cancel()
    child.send({ input, output }, (error) => { if (error) failure ??= error })
  })
}

async function inspectImageSource(input: string, output: string): Promise<BigIntStats> {
  const source = await stat(input, { bigint: true })
  if (!source.isFile()) throw new Error('Image input is not a regular file')
  if (resolve(input) === resolve(output)) throw new Error('Image input and output must be different files')
  try {
    const destination = await stat(output, { bigint: true })
    if (source.dev === destination.dev && source.ino === destination.ino) {
      throw new Error('Image input and output must be different files')
    }
    if ((await realpath(input)) === (await realpath(output))) {
      throw new Error('Image input and output must be different files')
    }
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
  }
  return source
}

async function assertUnchanged(input: string, source: BigIntStats): Promise<void> {
  const current = await stat(input, { bigint: true })
  if (source.dev !== current.dev || source.ino !== current.ino || source.size !== current.size ||
      source.mtimeNs !== current.mtimeNs || source.ctimeNs !== current.ctimeNs) {
    throw new Error('Image input changed during compression')
  }
}

async function worthwhileImage(path: string, size: bigint) {
  const encoded = await stat(path, { bigint: true })
  if (!encoded.isFile() || encoded.size <= BigInt(0)) throw new Error('Image processor produced no output')
  return savesEnough(size, encoded.size)
}

export async function compressImage(input: string, { output, signal, onSkip }: CompressionEngineOptions): Promise<CompressionEngineResult> {
  assertActive(signal)
  const source = await inspectImageSource(input, output)
  assertActive(signal)

  const directory = await mkdtemp(join(dirname(resolve(output)), '.compression-image-'))
  const temporary = join(directory, 'result.webp')
  try {
    if (source.size > maxImageBytes) return 'unsupported'
    const options = { dest: temporary, signal }
    const result = await encodeHeif(input, options) ?? await runProcessor(resolve(input), options)
    assertActive(signal)
    await assertUnchanged(input, source)
    if (result !== 'encoded') {
      onSkip?.(result === 'unsupported' ? 'IMAGE_HEIF' : result)
      return 'unsupported'
    }
    if (!await worthwhileImage(temporary, source.size)) return 'insufficient'
    assertActive(signal)
    await rename(temporary, output)
    return 'encoded'
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
