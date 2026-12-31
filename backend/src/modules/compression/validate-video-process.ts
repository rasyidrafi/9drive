import { capacityFailure } from '../workers/capacity.js'
import { mediaConfig } from '../../config/media.js'
import { pipeline } from 'node:stream/promises'
import { spawn } from 'node:child_process'
import { check, isInputPipeClosure, transfer, transferToCappedEncoder, unsafe } from './validate-io.js'
import { type Readable, Writable } from 'node:stream'
import type { Asset } from './validate.js'

import { decoderList } from './video-policy.js'

export const MAX_PROBE_BYTES = 2_147_483_648
export const MAX_LOG_BYTES = 262_144
export const MAX_VIDEO_PIXELS = 8_294_400
const EXIT_SUCCESS = 0
const PIPE = 'pipe'
const SIGKILL = 'SIGKILL'
const PROCESS_PATH_FALLBACK = '/usr/bin:/bin'

// WHY: Restrict demuxers, codecs, protocols, allocations, decode threads and external references.
// WHY: Processes receive bytes through pipes only: no paths, URLs, inherited environment, shell or temp files.
export const webmInput = ['-protocol_whitelist', PIPE, '-format_whitelist', 'matroska,webm', '-max_streams', '2',
  '-codec_whitelist', 'av1,libdav1d,libaom-av1,opus,libopus', '-threads', '2', '-max_pixels', '8294400', '-f', 'webm']
export const RESTRICTED_MOV_INPUT_ARGS = [
  '-protocol_whitelist', PIPE, '-format_whitelist', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0',
  '-max_streams', '4', '-codec_whitelist', decoderList, '-threads', '1',
  '-max_pixels', String(MAX_VIDEO_PIXELS), '-err_detect', 'explode', '-f', 'mov',
]

function decoderCommand(program: ProcessOptions['program'], isolated: boolean | undefined) {
  if (!isolated) return { command: program, prefix: [] }
  return { command: '/usr/bin/bwrap', prefix: [
    '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--dev', '/dev', '--chdir', '/', '--clearenv', '--setenv', 'LC_ALL', 'C',
    '--setenv', 'PATH', '/usr/bin', '--setenv', 'LD_LIBRARY_PATH', '/usr/lib/x86_64-linux-gnu/blas:/usr/lib/x86_64-linux-gnu/lapack',
    '--', '/usr/bin/prlimit',
    '--as=1610612736:1610612736', '--cpu=7200:7200', '--nofile=32:32', '--fsize=0:0', '--core=0:0',
    '--', `/usr/bin/${program}`,
  ] }
}

export type ProcessOptions = {
  isolated?: boolean
  program: 'ffmpeg' | 'ffprobe'
  logSettings?: Record<`${string}_LOG`, string>
  args: string[]
  assets: Asset[]
  signal: AbortSignal
  outputLimit: number
  consume?: (bytes: Buffer) => void
}
export type ProcessResult = { stdout: string; stderr: string; hashes: string[] }
type ProcessState = {
  overflow: boolean
  failed: boolean
  capacity?: Error
  outLength: number
  errLength: number
  out: Buffer[]
  err: Buffer[]
  consume: ((bytes: Buffer) => void) | undefined
  outputLimit: number
}
type ProcessStreams = {
  child: ReturnType<typeof spawn>
  stdin: Writable
  stdout: Readable
  stderr: Readable
  secondInput: Writable | undefined
}
type ProcessContext = {
  child: ReturnType<typeof spawn>
  stdin: Writable
  stdout: Readable
  stderr: Readable
  secondInput: Writable | undefined
  signal: AbortSignal
  state: ProcessState
  kill: () => void
  abort: () => void
  closed: Promise<number | null>
}

function spawnDecoder(options: ProcessOptions) {
  let child: ReturnType<typeof spawn>
  try {
    const { command, prefix } = decoderCommand(options.program, options.isolated)
    child = spawn(command, [...prefix, ...options.args], {
      stdio: options.assets.length === 2 ? [PIPE, PIPE, PIPE, PIPE] : [PIPE, PIPE, PIPE],
      env: { ...options.logSettings, PATH: mediaConfig.executablePath ?? PROCESS_PATH_FALLBACK, LANG: 'C', LC_ALL: 'C' },
    })
  } catch (error) { throw capacityFailure(error) ?? unsafe() }
  return child
}

function spawnProcessStreams(options: ProcessOptions): ProcessStreams {
  const child = spawnDecoder(options)
  const { stdin, stdout, stderr } = child
  const [, , , extraPipe] = child.stdio
  const secondInput = extraPipe instanceof Writable ? extraPipe : undefined
  if (!stdin || !stdout || !stderr || (options.assets.length === 2 && !secondInput)) {
    child.kill(SIGKILL)
    unsafe()
  }
  return { child, stdin, stdout, stderr, secondInput }
}

function wireFailureEvents(context: ProcessContext, allowEarlyClose: boolean): void {
  const fail = (error: unknown) => {
    context.state.capacity ??= capacityFailure(error)
    context.state.failed = true
    context.kill()
  }
  context.child.once('error', fail)
  context.stdin.on('error', error => {
    if (!allowEarlyClose || !isInputPipeClosure(error)) fail(error)
  })
  context.secondInput?.on('error', fail)
  context.stdout.on('error', fail)
  context.stderr.on('error', fail)
}

function wireOutputEvents(context: ProcessContext): void {
  context.stdout.on('data', (chunk: Buffer) => {
    const { state } = context
    state.outLength += chunk.length
    if (state.outLength > state.outputLimit) {
      state.overflow = true
      context.kill()
    } else if (state.consume !== undefined) {
      try {
        state.consume(chunk)
      } catch (error) {
        state.capacity ??= capacityFailure(error)
        state.failed = true
        context.kill()
      }
    } else state.out.push(chunk)
  })
  context.stderr.on('data', (chunk: Buffer) => {
    const { state } = context
    state.errLength += chunk.length
    if (state.errLength > MAX_LOG_BYTES) {
      state.overflow = true
      context.kill()
    } else state.err.push(chunk)
  })
}

function launchProcess(options: ProcessOptions, allowEarlyClose = false): ProcessContext {
  check(options.signal)
  const streams = spawnProcessStreams(options)
  const state: ProcessState = {
    overflow: false,
    failed: false,
    outLength: 0,
    errLength: 0,
    out: [],
    err: [],
    consume: options.consume,
    outputLimit: options.outputLimit,
  }
  const kill = () => {
    try {
      streams.child.kill(SIGKILL)
    } catch {
      return
    }
  }
  const abort = () => kill()
  const context: ProcessContext = {
    ...streams,
    signal: options.signal,
    state,
    kill,
    abort,
    closed: new Promise<number | null>(resolve => streams.child.once('close', code => resolve(code))),
  }
  options.signal.addEventListener('abort', abort, { once: true })
  if (options.signal.aborted) abort()
  wireFailureEvents(context, allowEarlyClose)
  wireOutputEvents(context)
  return context
}

function destinationFor(context: ProcessContext, index: number): Writable {
  if (index === 0) return context.stdin
  return context.secondInput ?? unsafe()
}

function processFailure(state: ProcessState): never {
  if (state.capacity) throw state.capacity
  const message = Buffer.concat(state.err).toString('utf8')
  if (/No space left on device|Disk quota exceeded/i.test(message)) {
    throw Object.assign(new Error('Insufficient disk space'), { code: 'INSUFFICIENT_DISK_SPACE' })
  }
  if (/Cannot allocate memory|Resource temporarily unavailable|pthread_create.*failed/i.test(message)) {
    throw Object.assign(new Error('Worker is at capacity'), { code: 'WORKER_CAPACITY' })
  }
  if (state.overflow || /exceeds max_pixels/i.test(message)) {
    throw Object.assign(new Error('Media resource limit exceeded'), { code: 'RESOURCE_LIMIT_EXCEEDED' })
  }
  if (/error (?:while )?decoding|invalid data found when processing input|invalid NAL unit|corrupt decoded frame|packet corrupt/i.test(message)) {
    throw Object.assign(new Error('Media decoding failed'), { code: 'DECODE_FAILED' })
  }
  return unsafe()
}

function validateProcessResult(state: ProcessState, results: PromiseSettledResult<string | number | null>[]): void {
  for (const result of results) {
    if (result.status === 'rejected') state.capacity ??= capacityFailure(result.reason)
  }
  if (state.failed || state.overflow || results.some(result => result.status === 'rejected')) processFailure(state)
  const exit = results[results.length - 1]
  if (exit.status !== 'fulfilled' || exit.value !== EXIT_SUCCESS) processFailure(state)
}

function formatProcessResult(state: ProcessState, results: PromiseSettledResult<string | number | null>[]): ProcessResult {
  return {
    stdout: state.consume !== undefined ? '' : Buffer.concat(state.out, state.outLength).toString('utf8'),
    stderr: Buffer.concat(state.err, state.errLength).toString('utf8'),
    hashes: results.slice(0, -1).flatMap(result => result.status === 'fulfilled' && typeof result.value === 'string' ? [result.value] : []),
  }
}

async function runStreamingProcess(options: ProcessOptions, capped = false): Promise<ProcessResult> {
  const context = launchProcess(options, capped)
  const pump = capped ? transferToCappedEncoder : transfer
  const feeds = options.assets.map((asset, index) =>
    pump(asset, { dest: destinationFor(context, index), signal: options.signal }).catch(error => {
      context.kill()
      throw error
    }))
  const results = await Promise.allSettled([...feeds, context.closed])
  context.signal.removeEventListener('abort', context.abort)
  check(context.signal)
  validateProcessResult(context.state, results)
  return formatProcessResult(context.state, results)
}

export function runProcess(options: ProcessOptions) {
  return runStreamingProcess(options)
}

// WHY: FFmpeg's size limit may close stdin before EOF. Return no input hash
// WHY: In that case the caller may only discard the result, never publish it.
export function runCappedEncode(asset: Asset, options: Omit<ProcessOptions, 'assets' | 'program'>) {
  return runStreamingProcess({ ...options, program: 'ffmpeg', assets: [asset] }, true)
}

const FIRST_BYTE = 0n
const ONE_BYTE = 1n
// WHY: Unlike validation, a prefix encode finishes before EOF. Keep full-input hashing strict elsewhere.
export async function encodePrefix(asset: Asset, options: Omit<ProcessOptions, 'assets' | 'program' | 'consume'>) {
  const source = await asset.open(FIRST_BYTE, asset.size - ONE_BYTE)
  const context = launchProcess({ ...options, program: 'ffmpeg', assets: [] }, true)
  try {
    const feed = pipeline(source, context.stdin, { signal: options.signal }).catch((error: NodeJS.ErrnoException) => {
      if (isInputPipeClosure(error)) return
      context.kill()
      throw error
    })
    const results = await Promise.allSettled([feed, context.closed])
    check(options.signal)
    if (results[0].status === 'rejected') throw capacityFailure(results[0].reason) ?? context.state.capacity ?? unsafe()
    validateProcessResult(context.state, [results[1]])
    return Buffer.concat(context.state.out)
  } finally {
    source.destroy()
    options.signal.removeEventListener('abort', context.abort)
  }
}
