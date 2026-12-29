import { isCurrentSourceCompressed } from '../media/version.js'
import { assertLegacyPreviewAllowed } from '../recovery/restrictions.js'
import { hasVerifiedPeopleSource, stageVerifiedPeopleSource } from './verified-people-source.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import type { SelectedFrame } from './frame-selection.js'
import { MAX_PREVIEW_BYTES } from './input-rendition.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import {
  type PreviewDispatch,
  remotePreviewFrames,
  type RemoteStage,
} from './still-preview-remote.js'
import {
  heicMimeTypes,
  type PreviewEdge,
  sharpMimeTypes,
  unavailable,
  unsupported,
  tooLarge,
} from './still-preview-render.js'
import {
  type FileWithAccount,
  MAX_STILL_BYTES,
} from './still-preview-source.js'

const MAX_CONCURRENT_RENDERS = 4
const RENDER_TIMEOUT_MS = 90_000
const MAX_VIDEO_BYTES = 10_737_418_240n
let running = 0

type VisualFrameOptions = {
  file: FileWithAccount
  task: string
  edge: PreviewEdge
  signal: AbortSignal
  singleFrame?: boolean
  adaptiveFace?: boolean
  authorize?: () => Promise<boolean>
  dispatch?: PreviewDispatch
  stage?: RemoteStage
}

type RemoteFrameOptions = {
  file: FileWithAccount
  task: string
  mimeType: string
  edge: PreviewEdge
  singleFrame: boolean
  adaptiveFace?: boolean
  signal: AbortSignal
  authorize?: () => Promise<boolean>
  dispatch?: PreviewDispatch
  stage?: RemoteStage
}

async function withRenderSlot<T>(
  disconnected: AbortSignal,
  render: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (disconnected.aborted) throw unavailable()
  if (running >= MAX_CONCURRENT_RENDERS)
    throw new HttpError(HTTP.TOO_MANY_REQUESTS, 'THUMBNAIL_BUSY', 'Retry thumbnail later.')
  running++
  try {
    return await render(AbortSignal.any([disconnected, AbortSignal.timeout(RENDER_TIMEOUT_MS)]))
  } finally {
    running--
  }
}

async function remoteFrames(options: RemoteFrameOptions): Promise<SelectedFrame[]> {
  try {
    return await remotePreviewFrames({
      file: options.file,
      task: options.task,
      mimeType: options.mimeType,
      edge: options.edge,
      singleFrame: options.singleFrame,
      ...(options.adaptiveFace === true ? { adaptiveFace: true } : {}),
      signal: options.signal,
      ...(options.authorize && { authorize: options.authorize }),
      ...(options.dispatch === undefined ? {} : { dispatch: options.dispatch }),
      ...(options.stage === undefined ? {} : { stage: options.stage }),
    })
  } catch (error) {
    if (options.signal.aborted) throw unavailable()
    if (error instanceof HttpError) throw error
    throw unavailable()
  }
}

function validateSource(file: FileWithAccount, task: string) {
  const mimeType = file.mimeType.toLowerCase()
  const video = isVideo(mimeType)
  if (
    !mediaAllowsTask(mimeType, task) ||
    (!video && !heicMimeTypes.has(mimeType) && !sharpMimeTypes.has(mimeType))
  )
    throw unsupported()
  const total = Number(file.sizeBytes)
  if (!Number.isSafeInteger(total) || total <= 0) throw unsupported()
  // WHY: Cap both the declared still size and actual streamed bytes.
  const limit = video ? MAX_VIDEO_BYTES : MAX_STILL_BYTES
  if (file.sizeBytes > limit) throw tooLarge()

  return mimeType
}

// WHY: A published S3 video may lose its ETag. Verify bounded bytes against the committed digest before dispatch.
function compressedVideoStage(file: FileWithAccount, { adaptiveFace, authorize }: Pick<VisualFrameOptions, 'adaptiveFace' | 'authorize'>): RemoteStage | undefined {
  if (!adaptiveFace || !isVideo(file.mimeType) || !isCurrentSourceCompressed(file) || !hasVerifiedPeopleSource(file)) return undefined
  return async (source, options) => {
    if (authorize && !await authorize()) throw unavailable()
    await stageVerifiedPeopleSource(source, options)
  }
}

export async function createVisualFrames({
  file,
  task,
  edge,
  signal: disconnected,
  singleFrame = false,
  adaptiveFace = task === 'face.analysis' && !singleFrame,
  dispatch,
  authorize,
  stage,
}: VisualFrameOptions): Promise<SelectedFrame[]> {
  await assertLegacyPreviewAllowed(file)
  const mimeType = validateSource(file, task)
  if (adaptiveFace !== (task === 'face.analysis' && !singleFrame)) throw unsupported()
  const verifiedStage = stage ?? compressedVideoStage(file, { adaptiveFace, authorize })
  return await withRenderSlot(disconnected, async (signal) => {
    const remote = await remoteFrames({
      file,
      task,
      mimeType,
      edge,
      singleFrame,
      ...(adaptiveFace === true ? { adaptiveFace: true } : {}),
      signal,
      ...(authorize && { authorize }),
      ...(dispatch === undefined ? {} : { dispatch }),
      ...(verifiedStage === undefined ? {} : { stage: verifiedStage }),
    })
    if (signal.aborted) throw unavailable()
    if (remote.some((frame) => frame.encoded.length > MAX_PREVIEW_BYTES)) throw tooLarge()
    return remote
  })
}
