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
const RENDER_TIMEOUT_MS = 15_000
let running = 0

type VisualFrameOptions = {
  file: FileWithAccount
  task: string
  edge: PreviewEdge
  signal: AbortSignal
  singleFrame?: boolean
  dispatch?: PreviewDispatch
  stage?: RemoteStage
}

type RemoteFrameOptions = {
  file: FileWithAccount
  task: string
  mimeType: string
  edge: PreviewEdge
  singleFrame: boolean
  signal: AbortSignal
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
      signal: options.signal,
      ...(options.dispatch === undefined ? {} : { dispatch: options.dispatch }),
      ...(options.stage === undefined ? {} : { stage: options.stage }),
    })
  } catch (error) {
    if (options.signal.aborted) throw unavailable()
    if (error instanceof HttpError) throw error
    throw unavailable()
  }
}

export async function createVisualFrames({
  file,
  task,
  edge,
  signal: disconnected,
  singleFrame = false,
  dispatch,
  stage,
}: VisualFrameOptions): Promise<SelectedFrame[]> {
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
  if (!video && file.sizeBytes > MAX_STILL_BYTES) throw tooLarge()

  return await withRenderSlot(disconnected, async (signal) => {
    const remote = await remoteFrames({
      file,
      task,
      mimeType,
      edge,
      singleFrame,
      signal,
      ...(dispatch === undefined ? {} : { dispatch }),
      ...(stage === undefined ? {} : { stage }),
    })
    if (signal.aborted) throw unavailable()
    if (remote.some((frame) => frame.encoded.length > MAX_PREVIEW_BYTES)) throw tooLarge()
    return remote
  })
}
