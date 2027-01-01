import { constants } from 'node:fs'
import { lstat, mkdir, open, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { MAX_VIDEO_RANGE_BYTES } from '../media-frames/budget.js'
import type { FaceSamplingMode, ReadRange } from '../media-frames/types.js'
import { videoFormats } from '../media/profile.js'
import { inputRendition, MAX_INPUT_FRAMES, MAX_PREVIEW_BYTES } from './input-rendition.js'
import { FACE_EVENT_SAMPLING_MODE } from './frame-face-selection.js'
import { MAX_ADAPTIVE_FACE_CANDIDATES, MAX_FACE_BINARY_BYTES } from './frame-wire.js'
import type { SelectedFrame } from './frame-selection.js'
import { taskSchema } from './tasks.js'
import {
  COMPACT_EDGE,
  DETAILED_EDGE,
  heicMimeTypes,
  MAX_STILL_BYTES,
  renderStillPreview,
  renderVideoPreview,
  sharpMimeTypes,
  type PreviewEdge,
} from './still-preview-render.js'

export const PREVIEW_TASK = 'ai.preview'
const MAX_VIDEO_STAGED_BYTES = 10_737_418_240
const PRIVATE_DIRECTORY = 0o700
const PRIVATE_FILE = 0o600
const FRAME_PREFIX = 'frame-'
const FRAME_SUFFIX = '.webp'
const ADAPTIVE_FACE_VIDEO_LIMIT = 12
const RIFF_FORM_START = 8
const RIFF_FORM_END = 12
const RIFF_HEADER_BYTES = 12
const VIDEO_MIME_TYPES = new Set<string>(videoFormats)
const FACE_ANALYSIS_TASK = 'face.analysis'

export type ExecuteOptions = {
  task: string
  input: string
  outputDir: string
  params: Record<string, unknown>
  signal: AbortSignal
  rangeInput?: { size: number; read: ReadRange }
}

type PreviewRequest = {
  mediaTask: string
  mimeType: string
  edge: PreviewEdge
  singleFrame: boolean
  adaptiveFace: boolean
  faceSampling?: FaceSamplingMode
  video: boolean
}

type ParsedMime = { mimeType: string; video: boolean }
type OpenInputOptions = { input: string; video: boolean; signal: AbortSignal }
type OpenedInput = { handle: FileHandle; size: number }
type WriteFramesOptions = { outputDir: string; frames: SelectedFrame[]; maxFrames: number; signal: AbortSignal }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertAbsolutePath(value: string, name: string): void {
  if (typeof value !== 'string' || value === '' || value.includes('\0') || !path.isAbsolute(value)) {
    throw new Error(`Invalid ${name} path.`)
  }
}

function parseMediaTask(params: Record<string, unknown>): string {
  const value = params.mediaTask
  if (typeof value !== 'string' || !taskSchema.safeParse(value).success) {
    throw new Error('Invalid preview media task.')
  }
  return value
}

function parseMime(value: unknown): ParsedMime {
  if (typeof value !== 'string' || value === '') throw new Error('Invalid preview MIME type.')
  const mimeType = value.toLowerCase()
  if (sharpMimeTypes.has(mimeType) || heicMimeTypes.has(mimeType)) {
    return { mimeType, video: false }
  }
  if (VIDEO_MIME_TYPES.has(mimeType)) return { mimeType, video: true }
  throw new Error('Unsupported preview MIME type.')
}

function parseEdge(value: unknown, mediaTask: string): PreviewEdge {
  if (value === undefined) {
    return inputRendition(mediaTask).edge === COMPACT_EDGE ? COMPACT_EDGE : DETAILED_EDGE
  }
  if (value === COMPACT_EDGE || value === DETAILED_EDGE) return value
  throw new Error('Invalid preview edge.')
}

function parseSingleFrame(value: unknown): boolean {
  if (value === undefined) return false
  if (typeof value !== 'boolean') throw new Error('Invalid preview frame mode.')
  return value
}

function parseAdaptiveFace(value: unknown, mediaTask: string): { adaptiveFace: boolean; faceSampling?: FaceSamplingMode } {
  if (value === undefined) return { adaptiveFace: false }
  if (typeof value === 'boolean') {
    if (value && mediaTask !== FACE_ANALYSIS_TASK) throw new Error('Unsupported adaptive face preview task.')
    return { adaptiveFace: value }
  }
  if (value === FACE_EVENT_SAMPLING_MODE) {
    if (mediaTask !== FACE_ANALYSIS_TASK) throw new Error('Unsupported adaptive face preview task.')
    return { adaptiveFace: true, faceSampling: FACE_EVENT_SAMPLING_MODE }
  }
  throw new Error('Invalid adaptive face preview mode.')
}

function isFaceEventMime(mimeType: string): boolean {
  return mimeType === 'image/gif' || mimeType === 'image/webp' || videoFormats.some(format => format === mimeType)
}

function validateEventSampling(
  faceSampling: FaceSamplingMode | undefined,
  { singleFrame, edge, mimeType }: { singleFrame: boolean; edge: PreviewEdge; mimeType: string },
): void {
  if (faceSampling === undefined) return
  if (singleFrame) throw new Error('Event face sampling requires multi-frame adaptive face analysis.')
  if (edge !== DETAILED_EDGE) throw new Error('Event face sampling requires the detailed preview edge.')
  if (!isFaceEventMime(mimeType)) throw new Error('Event face sampling requires animation or video.')
}

function parseRequest(params: unknown): PreviewRequest {
  if (!isRecord(params)) throw new Error('Invalid preview parameters.')
  const mediaTask = parseMediaTask(params)
  const { mimeType, video } = parseMime(params.mimeType)
  const singleFrame = parseSingleFrame(params.singleFrame)
  const edge = parseEdge(params.edge, mediaTask)
  const { adaptiveFace, faceSampling } = parseAdaptiveFace(params.adaptiveFace, mediaTask)
  if (mediaTask === FACE_ANALYSIS_TASK && !singleFrame && !adaptiveFace) throw new Error('Adaptive face mode required.')
  if (video && mediaTask !== FACE_ANALYSIS_TASK) throw new Error('Unsupported video preview task.')
  validateEventSampling(faceSampling, { singleFrame, edge, mimeType })
  return {
    mediaTask,
    mimeType,
    edge,
    singleFrame, adaptiveFace,
    ...(faceSampling === undefined ? {} : { faceSampling }),
    video,
  }
}

function maxFramesFor(request: PreviewRequest): number {
  if (request.singleFrame || request.mediaTask === 'image.caption') return 1
  const animated = request.mimeType === 'image/gif' || request.mimeType === 'image/webp'
  if (request.video || animated) {
    if (!request.adaptiveFace || request.mediaTask !== FACE_ANALYSIS_TASK) return MAX_INPUT_FRAMES
    return request.video ? ADAPTIVE_FACE_VIDEO_LIMIT : MAX_ADAPTIVE_FACE_CANDIDATES
  }
  return 1
}

function validateInputSize(size: number, video: boolean) {
  const limit = video ? MAX_VIDEO_STAGED_BYTES : MAX_STILL_BYTES
  if (!Number.isSafeInteger(size) || size > limit) throw new Error('Preview input too large.')
}

async function openInput({ input, video, signal }: OpenInputOptions): Promise<OpenedInput> {
  signal.throwIfAborted()
  const info = await lstat(input)
  if (!info.isFile() || info.size <= 0) throw new Error('Invalid preview input.')
  validateInputSize(info.size, video)
  const handle = await open(input, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const after = await handle.stat()
    if (
      !after.isFile() ||
      after.dev !== info.dev ||
      after.ino !== info.ino ||
      after.size !== info.size
    ) {
      throw new Error('Preview input changed.')
    }
    return { handle, size: after.size }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

async function readImageInput(options: OpenInputOptions): Promise<Buffer> {
  const { handle, size } = await openInput(options)
  try {
    const buffer = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      options.signal.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, offset, size - offset, offset)
      if (bytesRead <= 0) throw new Error('Incomplete preview input.')
      offset += bytesRead
    }
    const after = await handle.stat()
    if (after.size !== size) throw new Error('Preview input changed.')
    return buffer
  } finally {
    await handle.close()
  }
}

function validRange({
  start,
  end,
  requestedTotal,
  total,
  length,
}: {
  start: number
  end: number
  requestedTotal: number
  total: number
  length: number
}): boolean {
  return (
    requestedTotal === total &&
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    end >= start &&
    end < total &&
    Number.isSafeInteger(length) &&
    length > 0 &&
    length <= MAX_VIDEO_RANGE_BYTES
  )
}

function createRangeReader({ handle, total }: { handle: FileHandle; total: number }): ReadRange {
  return async ({ start, end, total: requestedTotal, signal }) => {
    signal.throwIfAborted()
    const length = end - start + 1
    if (!validRange({ start, end, requestedTotal, total, length })) {
      throw new RangeError('Invalid preview input range.')
    }
    const buffer = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset)
      if (bytesRead <= 0) throw new Error('Incomplete preview input range.')
      offset += bytesRead
    }
    return buffer
  }
}

function isWebp(bytes: Buffer): boolean {
  return (
    bytes.length >= RIFF_HEADER_BYTES &&
    bytes.toString('latin1', 0, 'RIFF'.length) === 'RIFF' &&
    bytes.toString('latin1', RIFF_FORM_START, RIFF_FORM_END) === 'WEBP'
  )
}

function validFrame(frame: SelectedFrame): boolean {
  return (
    Buffer.isBuffer(frame.encoded) &&
    frame.encoded.length >= 1 &&
    frame.encoded.length <= MAX_PREVIEW_BYTES &&
    isWebp(frame.encoded) &&
    Number.isSafeInteger(frame.timestampMs) &&
    frame.timestampMs >= 0
  )
}

function validateFrames(frames: SelectedFrame[], maxFrames: number): void {
  if (frames.length < 1 || frames.length > maxFrames) {
    throw new Error('Invalid preview frame count.')
  }
  let previous = -1
  let totalBytes = 0
  for (const frame of frames) {
    if (!validFrame(frame) || frame.timestampMs < previous) throw new Error('Invalid preview frame output.')
    previous = frame.timestampMs
    totalBytes += frame.encoded.length
    if (totalBytes > MAX_FACE_BINARY_BYTES) throw new Error('Invalid preview frame output.')
  }
}

async function writeFrames({
  outputDir,
  frames,
  maxFrames,
  signal,
}: WriteFramesOptions): Promise<Record<string, unknown>> {
  validateFrames(frames, maxFrames)
  await mkdir(outputDir, { recursive: true, mode: PRIVATE_DIRECTORY })
  const written: string[] = []
  try {
    const resultFrames: { file: string; timestampMs: number }[] = []
    for (const [index, frame] of frames.entries()) {
      signal.throwIfAborted()
      const name = `${FRAME_PREFIX}${index}${FRAME_SUFFIX}`
      await writeFile(path.join(outputDir, name), frame.encoded, {
        flag: 'wx',
        mode: PRIVATE_FILE,
        signal,
      })
      written.push(name)
      resultFrames.push({ file: name, timestampMs: frame.timestampMs })
    }
    return { frames: resultFrames }
  } catch (error) {
    for (const name of written) await unlink(path.join(outputDir, name)).catch(() => undefined)
    throw error
  }
}

async function executeImage(options: ExecuteOptions & { request: PreviewRequest; signal: AbortSignal }): Promise<Record<string, unknown>> {
  const input = await readImageInput({ input: options.input, video: false, signal: options.signal })
  let reachableDisplays: number | undefined
  const frames = await renderStillPreview({
    input,
    mimeType: options.request.mimeType,
    task: options.request.mediaTask,
    edge: options.request.edge,
    singleFrame: options.request.singleFrame,
    adaptiveFace: options.request.adaptiveFace,
    ...(options.request.faceSampling === undefined ? {} : { faceSampling: options.request.faceSampling }),
    onReachableDisplays: (count) => { reachableDisplays = count },
    signal: options.signal,
  })
  const result = await writeFrames({ outputDir: options.outputDir, frames,
    maxFrames: maxFramesFor(options.request), signal: options.signal })
  return options.request.adaptiveFace
    ? { ...result, adaptiveFace: true, ...(reachableDisplays === undefined ? {} : { reachableDisplays }) }
    : result
}

async function executeVideo(options: ExecuteOptions & { request: PreviewRequest; signal: AbortSignal }): Promise<Record<string, unknown>> {
  if (options.rangeInput !== undefined) {
    const { size, read } = options.rangeInput
    validateInputSize(size, true)
    if (size <= 0) throw new Error('Invalid preview input.')
    const boundedRead: ReadRange = async (range) => {
      const length = range.end - range.start + 1
      if (!validRange({ start: range.start, end: range.end, requestedTotal: range.total, total: size, length })) {
        throw new RangeError('Invalid preview input range.')
      }
      range.signal.throwIfAborted()
      const bytes = await read(range)
      range.signal.throwIfAborted()
      if (!Buffer.isBuffer(bytes) || bytes.length !== length) throw new Error('Incomplete preview input range.')
      return bytes
    }
    const frames = await renderVideoPreview({
      total: size,
      read: boundedRead,
      task: options.request.mediaTask,
      edge: options.request.edge,
      singleFrame: options.request.singleFrame,
      adaptiveFace: options.request.adaptiveFace,
      ...(options.request.faceSampling === undefined ? {} : { faceSampling: options.request.faceSampling }),
      signal: options.signal,
    })
    const result = await writeFrames({ outputDir: options.outputDir, frames,
      maxFrames: maxFramesFor(options.request), signal: options.signal })
    return options.request.adaptiveFace ? { ...result, adaptiveFace: true } : result
  }
  const opened = await openInput({ input: options.input, video: true, signal: options.signal })
  try {
    const read = createRangeReader({ handle: opened.handle, total: opened.size })
    const frames = await renderVideoPreview({
      total: opened.size,
      read,
      task: options.request.mediaTask,
      edge: options.request.edge,
      singleFrame: options.request.singleFrame,
      adaptiveFace: options.request.adaptiveFace,
      ...(options.request.faceSampling === undefined ? {} : { faceSampling: options.request.faceSampling }),
      signal: options.signal,
    })
    const result = await writeFrames({ outputDir: options.outputDir, frames,
      maxFrames: maxFramesFor(options.request), signal: options.signal })
    return options.request.adaptiveFace ? { ...result, adaptiveFace: true } : result
  } finally {
    await opened.handle.close()
  }
}

export async function execute(options: ExecuteOptions): Promise<Record<string, unknown>> {
  if (options.task !== PREVIEW_TASK) throw new Error('Unsupported preview task.')
  options.signal.throwIfAborted()
  assertAbsolutePath(options.outputDir, 'output')
  const request = parseRequest(options.params)
  if (options.rangeInput === undefined) assertAbsolutePath(options.input, 'input')
  else if (!request.video) throw new Error('Range input requires video.')
  if (request.video) return await executeVideo({ ...options, request })
  return await executeImage({ ...options, request })
}
