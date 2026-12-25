import { encodeHeif } from '../compression/heif.js'
import { maxImageBytes, savesEnough } from '../compression/policy.js'
import { fork } from 'node:child_process'
import { access, mkdtemp, realpath, rename, rm, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

type ImageResult = 'encoded' | 'unsupported' | 'insufficient'


// Image decoding and encoding happen in a killable process. A signal or a
// deadline therefore stops native libvips work as well as the JS caller.
const MAX_PROCESSING_MS = 120_000

function abortError(): Error {
  const error = new Error('Image compression cancelled')
  error.name = 'AbortError'
  return error
}

async function processorPath(): Promise<string> {
  const compiled = join(__dirname, 'image-processor.js')
  try {
    await access(compiled, constants.R_OK)
    return compiled
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    // Node 24 can execute the source directly during isolated TS tests. A
    // compiled deployment uses the .js file above, not a runtime TS loader.
    return join(__dirname, 'image-processor.ts')
  }
}

async function runProcessor(input: string, output: string, signal: AbortSignal): Promise<'encoded' | 'unsupported'> {
  if (signal.aborted) throw abortError()
  const script = await processorPath()
  if (signal.aborted) throw abortError()
  return new Promise((resolveResult, reject) => {
    const child = fork(script, [], {
      execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { PATH: process.env.PATH, UV_THREADPOOL_SIZE: '2', VIPS_CONCURRENCY: '1' },
    })
    let result: 'encoded' | 'unsupported' | undefined
    let failure: Error | undefined
    const cancel = () => { failure = abortError(); child.kill('SIGKILL') }
    const timer = setTimeout(() => {
      failure = new Error('Image compression timed out')
      child.kill('SIGKILL')
    }, MAX_PROCESSING_MS)
    timer.unref()
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    child.on('message', (message: unknown) => {
      if (!message || typeof message !== 'object') return
      const response = message as { result?: string; error?: string; code?: string }
      if (response.result === 'encoded' || response.result === 'unsupported') result = response.result
      else if (response.error) {
        failure = new Error(response.error)
        if (response.code) (failure as NodeJS.ErrnoException).code = response.code
      }
    })
    child.once('error', (error) => { failure ??= error })
    // 'close' also fires after a spawn error, whereas 'exit' is not guaranteed
    // in that case. Wait until the native process has actually stopped before
    // removing its scratch directory.
    child.once('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) failure = abortError()
      if (failure) reject(failure)
      else if (code !== 0 || !result) reject(new Error('Image processor exited unexpectedly'))
      else resolveResult(result)
    })
    if (!signal.aborted) child.send({ input, output }, (error) => { if (error) failure ??= error })
  })
}

/**
 * Encode a private, immutable local input to full-resolution WebP. The output
 * path is replaced atomically only on 'encoded'; it is untouched on skips,
 * errors and cancellation. Source and destination must not be the same file.
 *
 * This is an engine-side check, not a substitute for independently verifying
 * the uploaded bytes, metadata and media characteristics before publication.
 */
export async function compressImage(input: string, output: string, signal: AbortSignal): Promise<ImageResult> {
  if (signal.aborted) throw abortError()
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
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (signal.aborted) throw abortError()

  const directory = await mkdtemp(join(dirname(resolve(output)), '.compression-image-'))
  const temporary = join(directory, 'result.webp')
  try {
    if (source.size > maxImageBytes) return 'unsupported'
    const result = await encodeHeif(input, temporary, signal) ?? await runProcessor(resolve(input), temporary, signal)
    if (signal.aborted) throw abortError()
    const current = await stat(input, { bigint: true })
    if (source.dev !== current.dev || source.ino !== current.ino || source.size !== current.size ||
        source.mtimeNs !== current.mtimeNs || source.ctimeNs !== current.ctimeNs) {
      throw new Error('Image input changed during compression')
    }
    if (result === 'unsupported') return result
    const encoded = await stat(temporary, { bigint: true })
    if (!encoded.isFile() || encoded.size <= 0n) throw new Error('Image processor produced no output')
    if (!savesEnough(source.size, encoded.size)) return 'insufficient'
    if (signal.aborted) throw abortError()
    await rename(temporary, output)
    return 'encoded'
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
