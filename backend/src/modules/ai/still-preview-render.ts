import { type ChildProcess, fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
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
type DecoderRunOptions = { request: DecoderRequest; signal: AbortSignal }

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

async function runDecoder({ request, signal }: DecoderRunOptions): Promise<DecoderResult> {
  const script = fileURLToPath(new URL('./still-preview-decoder.ts', import.meta.url))
  return await new Promise((resolveResult, reject) => {
    const child = fork(script, [], {
      execArgv: ['--no-env-file'],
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
  return await runDecoder({ request: { input, edge, mimeType }, signal })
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
  adaptiveFace?: boolean
  onReachableDisplays?: (count: number) => void
  signal: AbortSignal
}

export async function renderStillPreview({
  input,
  mimeType,
  task,
  edge,
  singleFrame,
  adaptiveFace = false,
  onReachableDisplays,
  signal,
}: StillPreviewOptions): Promise<SelectedFrame[]> {
  if (heicMimeTypes.has(mimeType)) return await renderHeicPreview(input, { edge, signal })
  const preview = await decodePreview({ input, edge, mimeType, signal })
  let reachableDisplays: number | undefined
  const frames =
    preview.format === 'gif' || preview.format === 'webp'
      ? await sampleAnimation({
          input,
          mime: mimeType,
          signal,
          options: {
            edge,
            requireComplete: true,
            adaptiveFace,
            ...(adaptiveFace ? {
              onReachableDisplays: (count: number) => {
                if (!Number.isSafeInteger(count) || count < 1) throw unsupported()
                if (reachableDisplays !== undefined) throw unsupported()
                reachableDisplays = count
                onReachableDisplays?.(count)
              },
            } : {}),
          },
        })
      : []
  if (frames.length) {
    if (adaptiveFace && reachableDisplays === undefined) throw unsupported()
    return await selectFrames(frames, {
      task,
      video: false,
      signal,
      singleFrame,
      adaptiveFace,
      ...(reachableDisplays === undefined ? {} : { reachableDisplays }),
    })
  }
  return [{ encoded: preview.encoded, timestampMs: 0 }]
}

type VideoPreviewOptions = {
  total: number
  read: ReadRange
  task: string
  edge: PreviewEdge
  singleFrame: boolean
  adaptiveFace?: boolean
  signal: AbortSignal
}

export async function renderVideoPreview({
  total,
  read,
  task,
  edge,
  singleFrame,
  adaptiveFace = false,
  signal,
}: VideoPreviewOptions): Promise<SelectedFrame[]> {
  const frames = await sampleVideo({
    total,
    read,
    signal,
    edge,
    adaptiveFace,
  })
  if (!frames.length) throw unsupported()
  return await selectFrames(frames, { task, video: true, signal, singleFrame, adaptiveFace })
}
