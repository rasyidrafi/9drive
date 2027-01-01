import { z } from 'zod'
import { videoFormats } from '../media/profile.js'
import { sourceVersion } from '../media/version.js'
import type { FaceSamplingMode } from '../media-frames/types.js'
import { readReceipt } from '../renditions/remote-artifacts.js'
import { dispatch } from '../workers/dispatch.js'
import { processingObjectKey } from '../workers/processing-object.js'
import { aiConfig } from './config.js'
import { FACE_EVENT_SAMPLING_MODE } from './frame-face-selection.js'
import { MAX_PREVIEW_BYTES, MAX_INPUT_FRAMES } from './input-rendition.js'
import { MAX_ADAPTIVE_FACE_FRAMES, isAdaptiveFaceProfile } from './profile-spec.js'
import type { ProfileSpec } from './profile-catalog.js'
import { MAX_FACE_BINARY_BYTES } from './frame-wire.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { type FileWithAccount, previewSourceUnchanged } from './still-preview-source.js'
import {
  COMPACT_EDGE,
  DETAILED_EDGE,
  heicMimeTypes,
  type PreviewEdge,
  sharpMimeTypes,
  unavailable,
  unsupported,
} from './preview-policy.js'
import { taskSchema } from './tasks.js'

export type PreviewDispatch = typeof dispatch
export type RemotePreviewOptions = {
  file: FileWithAccount
  task: string
  mimeType: string
  edge: PreviewEdge
  singleFrame: boolean
  adaptiveFace?: boolean
  faceSampling?: FaceSamplingMode
  signal: AbortSignal
  authorize: () => Promise<boolean>
  onSubmission?: (id: string) => Promise<void>
  dispatch?: PreviewDispatch
}
export type WebpReceipt = { key: string; bytes: number; digest: string; mime: 'image/webp' }
export type PreviewFrame = WebpReceipt & { timestampMs: number }
type Receipts = Parameters<NonNullable<Parameters<PreviewDispatch>[0]['readReceipts']>>[0]
const frame = z.strictObject({ file: z.string(), timestampMs: z.int().nonnegative() })
const manifest = z.strictObject({
  frames: z.array(frame).min(1).max(MAX_ADAPTIVE_FACE_FRAMES),
  adaptiveFace: z.literal(true).optional(), reachableDisplays: z.int().positive().optional(),
})
const faceEventsCutoffSchema = z.iso.datetime()
const FACE_EVENT_ANIMATION_MIME_TYPES = new Set(['image/gif', 'image/webp'])
const ADAPTIVE_FACE_DIMENSION = 512
const ADAPTIVE_FACE_MAX_FACES = 16
const FACE_EVENTS_CUTOFF_ERROR = 'AI_FACE_EVENTS_NOT_BEFORE must be a UTC ISO 8601 timestamp'

export function faceEventsCutoff(value: string | undefined): Date | undefined {
  if (value === undefined || value === '') return undefined
  if (!faceEventsCutoffSchema.safeParse(value).success) throw new Error(FACE_EVENTS_CUTOFF_ERROR)
  const cutoff = new Date(value)
  if (!Number.isFinite(cutoff.getTime())) throw new Error(FACE_EVENTS_CUTOFF_ERROR)
  return cutoff
}

function isAdaptiveFaceDescriptor(profile: ProfileSpec | undefined): profile is ProfileSpec {
  return (
    profile !== undefined &&
    profile.task === 'face.analysis' &&
    isAdaptiveFaceProfile(profile) &&
    profile.sampling === 'face-adaptive-v2' &&
    profile.adapter === 'yunet-edgeface-s-gamma-v1' &&
    profile.releaseLock === 'edgeface-release-v2'
  )
}

function isPinnedAdaptiveFaceProfile(profile: ProfileSpec | undefined): profile is ProfileSpec {
  return (
    isAdaptiveFaceDescriptor(profile) &&
    profile.maxFrames === MAX_ADAPTIVE_FACE_FRAMES &&
    profile.maxFaces === ADAPTIVE_FACE_MAX_FACES &&
    profile.dimension === ADAPTIVE_FACE_DIMENSION &&
    profile.peoplePolicy === 'edgeface-s-heuristic-v1' &&
    profile.video === true
  )
}

function isFaceEventMime(mimeType: string): boolean {
  const mime = mimeType.toLowerCase()
  return FACE_EVENT_ANIMATION_MIME_TYPES.has(mime) || videoFormats.some(format => format === mime)
}

function isFaceEventJob(input: {
  task: string
  adaptiveFace: boolean
  singleFrame: boolean
  edge: PreviewEdge
  profile?: ProfileSpec
  mimeType: string
}): boolean {
  return (
    input.task === 'face.analysis' &&
    input.adaptiveFace &&
    !input.singleFrame &&
    input.edge === DETAILED_EDGE &&
    isPinnedAdaptiveFaceProfile(input.profile) &&
    isFaceEventMime(input.mimeType) &&
    mediaAllowsTask(input.mimeType, input.task)
  )
}

export function faceSamplingForJob(input: {
  job: { createdAt: Date }
  profile?: ProfileSpec
  task: string
  mimeType: string
  edge: PreviewEdge
  singleFrame: boolean
  adaptiveFace: boolean
}): FaceSamplingMode | undefined {
  if (!isFaceEventJob(input)) return undefined
  const cutoff = faceEventsCutoff(aiConfig.faceEventsNotBefore)
  if (cutoff === undefined) return undefined
  const createdAt = input.job.createdAt
  if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())) return undefined
  /* WHY: AiJob.createdAt is immutable; retries and repairs keep the sampler chosen at cutover,
   * independent of attempt, queuedAt or the current date. */
  return createdAt.getTime() >= cutoff.getTime() ? FACE_EVENT_SAMPLING_MODE : undefined
}

export function resolvePreviewFaceSampling({
  task,
  mimeType,
  edge,
  singleFrame,
  adaptiveFace,
  faceSampling,
}: {
  task: string
  mimeType: string
  edge: PreviewEdge
  singleFrame: boolean
  adaptiveFace: boolean
  faceSampling?: FaceSamplingMode
}): FaceSamplingMode | undefined {
  if (adaptiveFace !== (task === 'face.analysis' && !singleFrame)) throw unsupported()
  if (faceSampling === undefined) return undefined
  const mode: unknown = faceSampling
  if (mode !== FACE_EVENT_SAMPLING_MODE) throw unsupported()
  if (!adaptiveFace || edge !== DETAILED_EDGE || !isFaceEventMime(mimeType)) throw unsupported()
  return FACE_EVENT_SAMPLING_MODE
}

export async function webpReceipt(context: Receipts, { name, maxBytes }: { name: string; maxBytes: number }): Promise<WebpReceipt> {
  const receipt = await readReceipt(context.directory, { name, maxBytes })
  const { digest, key, bytes, mime } = receipt
  if (mime !== 'image/webp' || key !== processingObjectKey({ jobId: context.jobId, name, digest })) throw unavailable()
  return { key, bytes, digest, mime }
}

function frameLimit(options: RemotePreviewOptions) {
  if (options.singleFrame || options.task === 'image.caption') return 1
  return options.adaptiveFace ? MAX_ADAPTIVE_FACE_FRAMES : MAX_INPUT_FRAMES
}

async function receipts(context: Receipts, options: RemotePreviewOptions): Promise<PreviewFrame[]> {
  const value = manifest.parse(context.result)
  if (Boolean(value.adaptiveFace) !== Boolean(options.adaptiveFace) || value.frames.length > frameLimit(options)) throw unavailable()
  const frames: PreviewFrame[] = []
  let previous = -1
  let remaining = MAX_FACE_BINARY_BYTES
  for (const [index, { file, timestampMs }] of value.frames.entries()) {
    if (file !== `frame-${index}.webp` || timestampMs < previous || remaining <= 0) throw unavailable()
    const receipt = await webpReceipt(context, { name: file, maxBytes: Math.min(MAX_PREVIEW_BYTES, remaining) })
    if (receipt.bytes > remaining) throw unavailable()
    frames.push({ ...receipt, timestampMs })
    previous = timestampMs
    remaining -= receipt.bytes
  }
  return frames
}

function parsePreviewMime(value: unknown): string {
  if (typeof value !== 'string' || value === '') throw unavailable()
  return value.toLowerCase()
}

function parsePreviewSize(file: FileWithAccount): number {
  const size = Number(file.sizeBytes)
  if (!Number.isSafeInteger(size) || size <= 0) throw unavailable()
  return size
}

function parsePreviewEdge(value: unknown): PreviewEdge {
  if (value === COMPACT_EDGE || value === DETAILED_EDGE) return value
  throw unsupported()
}

function parsePreviewTarget({ task, mimeType }: { task: string; mimeType: string }): boolean {
  if (!taskSchema.safeParse(task).success || !mediaAllowsTask(mimeType, task)) throw unsupported()
  const video = isVideo(mimeType)
  if (video) {
    if (!videoFormats.some(format => format === mimeType)) throw unsupported()
  } else if (!sharpMimeTypes.has(mimeType) && !heicMimeTypes.has(mimeType)) throw unsupported()
  return video
}

function parsePreviewMode(
  options: RemotePreviewOptions,
  { task, mimeType, edge }: { task: string; mimeType: string; edge: PreviewEdge },
) {
  const singleFrame: unknown = options.singleFrame
  const adaptiveFace: unknown = options.adaptiveFace ?? false
  if (typeof singleFrame !== 'boolean' || typeof adaptiveFace !== 'boolean') throw unsupported()
  const faceSampling = resolvePreviewFaceSampling({
    task, mimeType, edge, singleFrame, adaptiveFace,
    ...(options.faceSampling === undefined ? {} : { faceSampling: options.faceSampling }),
  })
  return { singleFrame, adaptiveFace, faceSampling }
}

export async function remotePreviewFrames(options: RemotePreviewOptions): Promise<PreviewFrame[]> {
  const { file, task, edge, signal } = options
  if (file.provider !== 's3') throw unavailable()
  const mimeType = parsePreviewMime(options.mimeType)
  const size = parsePreviewSize(file)
  const parsedEdge = parsePreviewEdge(edge)
  const video = parsePreviewTarget({ task, mimeType })
  const { singleFrame, adaptiveFace, faceSampling } = parsePreviewMode(options, { task, mimeType, edge: parsedEdge })
  const check = async () => !signal.aborted && await options.authorize() &&
    await previewSourceUnchanged(file)
  if (!await check()) throw unavailable()
  let frames: PreviewFrame[] | undefined
  await (options.dispatch ?? dispatch)({
    task: 'ai.preview', userId: file.userId, signal, check, onSubmission: options.onSubmission,
    ...(faceSampling === undefined ? {} : { singleAttempt: true }),
    sourceRef: { id: file.id, size, version: sourceVersion(file) },
    ...(video ? { rangeSource: { size } } : {}),
    params: { mediaTask: task, edge: parsedEdge, mimeType, singleFrame,
      adaptiveFace: faceSampling ?? adaptiveFace,
      ...(video ? { inputMode: 'range', sizeBytes: size } : {}) },
    readReceipts: async context => { frames = await receipts(context, options); return {} },
  })
  if (!frames || !await check()) throw unavailable()
  return frames
}
