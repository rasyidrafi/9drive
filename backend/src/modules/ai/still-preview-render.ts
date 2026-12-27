import { type ChildProcess, fork } from 'node:child_process'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { mediaConfig } from '../../config/media.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { sampleAnimation, sampleVideo } from '../media-frames/sample.js'
import { decodeFirstFramePng } from '../media-frames/still.js'
import { selectFrames, type SelectedFrame } from './frame-selection.js'
import type { ReadRange } from '../media-frames/types.js'

export const COMPACT_EDGE = 384
export const DETAILED_EDGE = 1536
export type PreviewEdge = typeof COMPACT_EDGE | typeof DETAILED_EDGE
export const MAX_STILL_BYTES = 16_777_216
export const sharpMimeTypes = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
])
export const heicMimeTypes = new Set(['image/heic', 'image/heif'])
export const videoMimeType = (mimeType: string): boolean => mimeType.toLowerCase().startsWith('video/')

const FORMAT_BOX_TYPE_START = 4
const FORMAT_BOX_BRAND_START = 8
const FORMAT_BOX_BRAND_END = 12
const HEIC_BRANDS = new Set(['heic', 'heix', 'mif1'])
const DECODER_SCRIPT = 'still-preview-decoder'
const VIPS_CONCURRENCY = '1'
const THREADPOOL_SIZE = '2'

export function tooLarge() {
  return new HttpError(
    HTTP.CONTENT_TOO_LARGE,
    'THUMBNAIL_TOO_LARGE',
    'Image exceeds the thumbnail size limit.',
  )
}

export function unavailable() {
  return new HttpError(HTTP.BAD_GATEWAY, 'THUMBNAIL_UNAVAILABLE', 'Could not retrieve image.')
}

export function unsupported() {
  return new HttpError(
    HTTP.UNSUPPORTED_MEDIA_TYPE,
    'THUMBNAIL_UNSUPPORTED',
    'Cannot generate a thumbnail for this media.',
  )
}

type DecoderRequest = {
  input: Buffer | Uint8Array
  edge: PreviewEdge
  mimeType: string
}

type DecoderResult = { format: string; encoded: Buffer }
type DecodeOptions = DecoderRequest & { signal: AbortSignal }
type DecoderRunOptions = { script: string; request: DecoderRequest; signal: AbortSignal }

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

async function decoderPath(): Promise<string> {
  const compiled = join(__dirname, `${DECODER_SCRIPT}.js`)
  try {
    await access(compiled, constants.R_OK)
    return compiled
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
    return join(__dirname, `${DECODER_SCRIPT}.ts`)
  }
}

function parseDecoderResult(message: unknown): DecoderResult | Error | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  if ('error' in message) return new Error('Preview decoder failed')
  if (!('result' in message)) return undefined
  const result = message.result
  if (typeof result !== 'object' || result === null) return undefined
  const { encoded, format } = result as { encoded?: unknown; format?: unknown }
  if (!(encoded instanceof Uint8Array) || typeof format !== 'string') return undefined
  return { encoded: Buffer.from(encoded), format }
}

function killDecoder(child: ChildProcess): void {
  try {
    child.kill('SIGKILL')
  } catch {
    /* WHY: Cleanup must not replace the decoder failure. */
  }
}

async function runDecoder({ script, request, signal }: DecoderRunOptions): Promise<DecoderResult> {
  return await new Promise((resolveResult, reject) => {
    const child = fork(script, [], {
      execArgv: [],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: {
        PATH: mediaConfig.executablePath,
        LANG: 'C',
        LC_ALL: 'C',
        VIPS_CONCURRENCY,
        UV_THREADPOOL_SIZE: THREADPOOL_SIZE,
      },
    })
    let result: DecoderResult | undefined
    let failure: Error | undefined
    const cancel = () => {
      failure = new Error('Preview decoder cancelled')
      killDecoder(child)
    }
    signal.addEventListener('abort', cancel, { once: true })
    child.on('message', (message: unknown) => {
      const parsed = parseDecoderResult(message)
      if (parsed instanceof Error) failure = parsed
      else if (parsed !== undefined) result = parsed
    })
    child.once('error', (error) => { failure ??= error })
    // WHY: Close waits for the isolated decoder process before releasing the render slot.
    child.once('close', (code) => {
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) reject(new Error('Preview decoder cancelled'))
      else if (failure) reject(failure)
      else if (code !== 0 || result === undefined)
        reject(new Error('Preview decoder exited unexpectedly'))
      else resolveResult(result)
    })
    if (signal.aborted) return cancel()
    child.send(request, (error) => {
      if (error) {
        failure ??= error
        killDecoder(child)
      }
    })
  })
}

export async function decodePreview({
  input,
  edge,
  mimeType,
  signal,
}: DecodeOptions): Promise<DecoderResult> {
  signal.throwIfAborted()
  const script = await decoderPath()
  signal.throwIfAborted()
  return await runDecoder({ script, request: { input, edge, mimeType }, signal })
}

function hasHeifContainer(input: Buffer): boolean {
  if (input.length < FORMAT_BOX_BRAND_END) return false
  if (
    input.toString('latin1', FORMAT_BOX_TYPE_START, FORMAT_BOX_BRAND_START) !== 'ftyp' ||
    !HEIC_BRANDS.has(
      input.toString('latin1', FORMAT_BOX_BRAND_START, FORMAT_BOX_BRAND_END),
    )
  )
    return false
  return true
}

async function renderHeicPreview(
  input: Buffer,
  { edge, signal }: { edge: PreviewEdge; signal: AbortSignal },
): Promise<SelectedFrame[]> {
  // WHY: ffmpeg also accepts movies; do not decode a renamed MP4 as HEIF.
  if (!hasHeifContainer(input)) throw unsupported()
  const png = await decodeFirstFramePng({
    input,
    signal,
    edge: edge === DETAILED_EDGE ? edge : undefined,
  })
  const preview = await decodePreview({ input: png, edge, mimeType: 'image/png', signal })
  return [{ encoded: preview.encoded, timestampMs: 0 }]
}

type StillPreviewOptions = {
  input: Buffer
  mimeType: string
  task: string
  edge: PreviewEdge
  singleFrame: boolean
  signal: AbortSignal
}

export async function renderStillPreview({
  input,
  mimeType,
  task,
  edge,
  singleFrame,
  signal,
}: StillPreviewOptions): Promise<SelectedFrame[]> {
  if (heicMimeTypes.has(mimeType)) return await renderHeicPreview(input, { edge, signal })
  const preview = await decodePreview({ input, edge, mimeType, signal })
  const frames =
    preview.format === 'gif' || preview.format === 'webp'
      ? await sampleAnimation({
          input,
          mime: mimeType,
          signal,
          options: { edge, requireComplete: true },
        })
      : []
  if (frames.length) {
    return await selectFrames(frames, { task, video: false, signal, singleFrame })
  }
  return [{ encoded: preview.encoded, timestampMs: 0 }]
}

type VideoPreviewOptions = {
  total: number
  read: ReadRange
  task: string
  edge: PreviewEdge
  singleFrame: boolean
  signal: AbortSignal
}

export async function renderVideoPreview({
  total,
  read,
  task,
  edge,
  singleFrame,
  signal,
}: VideoPreviewOptions): Promise<SelectedFrame[]> {
  const frames = await sampleVideo({ total, read, signal, edge, faceSampling: task === 'face.analysis' })
  if (!frames.length) throw unsupported()
  return await selectFrames(frames, { task, video: true, signal, singleFrame })
}
