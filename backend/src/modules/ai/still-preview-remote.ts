import { sourceVersion } from '../media/version.js'
import { dispatch as platformDispatch } from '../workers/dispatch.js'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { stageSource } from '../renditions/source.js'
import { webpSize } from '../renditions/storyboard-webp.js'
import type { SelectedFrame } from './frame-selection.js'
import { MAX_INPUT_FRAMES, MAX_PREVIEW_BYTES } from './input-rendition.js'
import {
  type FileWithAccount,
  previewSourceUnchanged,
  RangeUnsupported,
  sourceReader,
  unavailable,
} from './still-preview-source.js'
import type { PreviewEdge } from './still-preview-render.js'

// DESIGN: Only trusted processing workers receive original media.
// DESIGN: Inference workers continue receiving bounded, verified WebP frames only.
const PREVIEW_TASK = 'ai.preview'
const PREVIEW_PRIORITY = 3
const PRIVATE_DIRECTORY = 0o700
const MAX_ARTIFACT_NAME = 190
const SAFE_FLAT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/
const RIFF_HEADER_BYTES = 12
const CHUNK_FOURCC_BYTES = 4
const CHUNK_SIZE_OFFSET = 4
const CHUNK_HEADER_BYTES = 8
const MAX_CHUNKS = 64
const PRIVATE_CHUNKS = new Set(['EXIF', 'XMP ', 'ICCP', 'ANIM', 'ANMF'])
const IMAGE_ANIMATED_MIMES = new Set(['image/gif', 'image/webp'])
const STATIC_FRAME_LIMIT = 1

export type PreviewDispatchOptions = {
  userId: string
  task: string
  signal: AbortSignal
  input: string
  sourceRef?: import('../workers/processing-source.js').SourceRef
  rangeSource?: import('../workers/processing-range.js').RangeSource
  outputDir: string
  params: Record<string, unknown>
  priority?: number
  check?: () => Promise<boolean>
}

export type PreviewDispatch = (
  options: PreviewDispatchOptions,
) => Promise<Record<string, unknown>>
export type RemoteStage = (
  file: FileWithAccount,
  options: { destination: string; signal: AbortSignal },
) => Promise<void>

export type RemotePreviewOptions = {
  file: FileWithAccount
  task: string
  mimeType: string
  edge: PreviewEdge
  singleFrame: boolean
  signal: AbortSignal
  authorize?: () => Promise<boolean>
  dispatch?: PreviewDispatch
  stage?: RemoteStage
}

type PreviewRunner = { dispatch: PreviewDispatch }
type Scratch = { root: string; input: string; outputDir: string; rangeSource?: { size: number; read: ReturnType<typeof sourceReader> } }

type PrepareOptions = { file: FileWithAccount; signal: AbortSignal; stage: RemoteStage }
type DispatchOptions = {
  options: RemotePreviewOptions
  scratch: Scratch
  runner: PreviewRunner
}
type ReadOptions = { directory: string; name: string; maxBytes: number; signal: AbortSignal }
type ResultFrameOptions = { entry: unknown; previous: number }
type ValidateOptions = {
  directory: string
  result: Record<string, unknown>
  edge: PreviewEdge
  maxFrames: number
  signal: AbortSignal
}



function maxFramesFor({
  task,
  mimeType,
  singleFrame,
}: Pick<RemotePreviewOptions, 'task' | 'mimeType' | 'singleFrame'>): number {
  if (singleFrame || task === 'image.caption') return STATIC_FRAME_LIMIT
  const normalized = mimeType.toLowerCase()
  if (normalized.startsWith('video/') || IMAGE_ANIMATED_MIMES.has(normalized)) return MAX_INPUT_FRAMES
  return STATIC_FRAME_LIMIT
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function flatName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || value.length > MAX_ARTIFACT_NAME) return undefined
  if (value.includes('/') || value.includes('\\') || value.includes('\0')) return undefined
  return SAFE_FLAT_NAME.test(value) ? value : undefined
}

async function readArtifact({ directory, name, maxBytes, signal }: ReadOptions): Promise<Buffer> {
  const target = path.join(directory, name)
  const before = await lstat(target)
  if (!before.isFile() || before.size <= 0 || before.size > maxBytes) throw unavailable()
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const after = await handle.stat()
    if (
      !after.isFile() ||
      after.size !== before.size ||
      after.dev !== before.dev ||
      after.ino !== before.ino
    ) {
      throw unavailable()
    }
    const bytes = Buffer.allocUnsafe(after.size)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead <= 0) throw unavailable()
      offset += bytesRead
    }
    return bytes
  } finally {
    await handle.close()
  }
}

function hasPrivateChunks(bytes: Buffer): boolean {
  let offset = RIFF_HEADER_BYTES
  for (let index = 0; offset < bytes.length; index++) {
    if (index >= MAX_CHUNKS) return true
    if (offset + CHUNK_HEADER_BYTES > bytes.length) return true
    const type = bytes.toString('latin1', offset, offset + CHUNK_FOURCC_BYTES)
    const length = bytes.readUInt32LE(offset + CHUNK_SIZE_OFFSET)
    const end = offset + CHUNK_HEADER_BYTES + length
    if (end > bytes.length) return true
    if (PRIVATE_CHUNKS.has(type)) return true
    offset = end + (length & 1)
  }
  return offset !== bytes.length
}

function validateWebpArtifact(bytes: Buffer, edge: PreviewEdge): void {
  const size = webpSize(bytes)
  if (size === null || size.width > edge || size.height > edge || hasPrivateChunks(bytes)) {
    throw unavailable()
  }
}

function parseResultFrame({ entry, previous }: ResultFrameOptions): { file: string; timestampMs: number } {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw unavailable()
  const { file, timestampMs } = entry as { file?: unknown; timestampMs?: unknown }
  const name = flatName(file)
  if (name === undefined) throw unavailable()
  if (
    typeof timestampMs !== 'number' ||
    !Number.isSafeInteger(timestampMs) ||
    timestampMs < 0 ||
    timestampMs < previous
  ) {
    throw unavailable()
  }
  return { file: name, timestampMs }
}

async function validatePreviewResult({
  directory,
  result,
  edge,
  maxFrames,
  signal,
}: ValidateOptions): Promise<SelectedFrame[]> {
  const frames = result.frames
  if (!isUnknownArray(frames) || frames.length < 1 || frames.length > maxFrames) {
    throw unavailable()
  }
  const names = new Set<string>()
  const selected: SelectedFrame[] = []
  let previous = -1
  for (const entry of frames) {
    signal.throwIfAborted()
    const parsed = parseResultFrame({ entry, previous })
    if (names.has(parsed.file)) throw unavailable()
    names.add(parsed.file)
    const bytes = await readArtifact({
      directory,
      name: parsed.file,
      maxBytes: MAX_PREVIEW_BYTES,
      signal,
    })
    validateWebpArtifact(bytes, edge)
    selected.push({ encoded: bytes, timestampMs: parsed.timestampMs })
    previous = parsed.timestampMs
  }
  return selected
}

async function defaultStage(file: FileWithAccount, options: { destination: string; signal: AbortSignal }): Promise<void> {
  await stageSource(file, options)
}

const SMALL_VIDEO_BYTES = 33_554_432n
const FALLBACK_VIDEO_BYTES = 67_108_864n

async function adaptiveSource(file: FileWithAccount, signal: AbortSignal) {
  if (!file.mimeType.toLowerCase().startsWith('video/') || file.sizeBytes <= SMALL_VIDEO_BYTES) return
  const read = sourceReader({ file, video: true })
  const size = Number(file.sizeBytes)
  // WHY: Probe only if unsupported ranges can fall back without an unbounded download.
  if (file.sizeBytes <= FALLBACK_VIDEO_BYTES) {
    try {
      await read({ start: 0, end: 0, total: size, signal })
    } catch (error) {
      if (error instanceof RangeUnsupported && !signal.aborted) return
      throw error
    }
  }
  return { size, read }
}

async function prepareScratch({ file, signal, stage }: PrepareOptions): Promise<Scratch> {
  const root = await mkdtemp(path.join(tmpdir(), '9drive-preview-'))
  try {
    const input = path.join(root, 'input')
    const outputDir = path.join(root, 'output')
    await mkdir(outputDir, { mode: PRIVATE_DIRECTORY })
    const rangeSource = await adaptiveSource(file, signal)
    if (rangeSource) return { root, input, outputDir, rangeSource }
    if (file.provider === 's3' && stage === defaultStage) return { root, input, outputDir }
    await stage(file, { destination: input, signal })
    const staged = await lstat(input)
    if (!staged.isFile() || BigInt(staged.size) !== file.sizeBytes) throw unavailable()
    return { root, input, outputDir }
  } catch {
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
    throw unavailable()
  }
}

async function callDispatch({
  options,
  scratch,
  runner,
}: DispatchOptions): Promise<Record<string, unknown>> {
  const { file, task, mimeType, edge, singleFrame, signal } = options
  const params: Record<string, unknown> = {
    mediaTask: task,
    mimeType: mimeType.toLowerCase(),
    edge,
    singleFrame,
    sizeBytes: Number(file.sizeBytes),
    inputMode: scratch.rangeSource ? 'range' : 'full',
  }
  try {
    const result: unknown = await runner.dispatch({
      userId: file.userId,
      task: PREVIEW_TASK,
      signal,
      input: scratch.input,
      ...(file.provider === 's3' && options.stage === undefined && { sourceRef: { id: file.id, version: sourceVersion(file), size: Number(file.sizeBytes) } }),
      ...(scratch.rangeSource && { rangeSource: scratch.rangeSource }),
      outputDir: scratch.outputDir,
      params,
      priority: PREVIEW_PRIORITY,
      check: async () => {
        if (signal.aborted) return false
        try {
          if (options.authorize && !await options.authorize()) return false
          return await previewSourceUnchanged(file)
        } catch {
          return false
        }
      },
    })
    if (!isRecord(result)) throw new Error('Invalid preview dispatch result.')
    return result
  } catch {
    throw unavailable()
  }
}

export async function remotePreviewFrames(
  options: RemotePreviewOptions,
): Promise<SelectedFrame[]> {
  const runner = { dispatch: options.dispatch ?? platformDispatch }
  options.signal.throwIfAborted()
  if (!(await previewSourceUnchanged(options.file))) throw unavailable()
  const stage = options.stage ?? defaultStage
  const scratch = await prepareScratch({ file: options.file, signal: options.signal, stage })
  try {
    const result = await callDispatch({ options, scratch, runner })
    const frames = await validatePreviewResult({
      directory: scratch.outputDir,
      result,
      edge: options.edge,
      maxFrames: maxFramesFor(options),
      signal: options.signal,
    })
    options.signal.throwIfAborted()
    if (!(await previewSourceUnchanged(options.file))) throw unavailable()
    return frames
  } finally {
    await rm(scratch.root, { recursive: true, force: true }).catch(() => undefined)
  }
}
