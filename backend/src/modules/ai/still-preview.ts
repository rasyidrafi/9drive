import { assertOriginalPreviewAllowed } from '../recovery/restrictions.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import {
  type PreviewDispatch,
  remotePreviewFrames,
  type PreviewFrame,
} from './still-preview-remote.js'
import {
  heicMimeTypes,
  type PreviewEdge,
  sharpMimeTypes,
  unavailable,
  unsupported,
  tooLarge,
} from './preview-policy.js'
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
  authorize: () => Promise<boolean>
  dispatch?: PreviewDispatch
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

export async function createVisualFrames(options: VisualFrameOptions): Promise<PreviewFrame[]> {
  const { file, task, singleFrame = false, adaptiveFace = task === 'face.analysis' && !singleFrame } = options
  await assertOriginalPreviewAllowed(file)
  const mimeType = validateSource(file, task)
  if (adaptiveFace !== (task === 'face.analysis' && !singleFrame)) throw unsupported()
  return await withRenderSlot(options.signal, async signal => {
    try {
      return await remotePreviewFrames({ ...options, signal, mimeType, singleFrame, adaptiveFace })
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw unavailable()
    }
  })
}
