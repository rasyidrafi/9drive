import { z } from 'zod'
import { pinnedRecoveryPresentation } from '../media/recovered-input.js'
import { sourceVersion } from '../media/version.js'
import { readReceipt } from '../renditions/remote-artifacts.js'
import { dispatch } from '../workers/dispatch.js'
import { processingObjectKey } from '../workers/processing-object.js'
import { MAX_PREVIEW_BYTES, MAX_INPUT_FRAMES } from './input-rendition.js'
import { MAX_ADAPTIVE_FACE_FRAMES } from './profile-spec.js'
import { MAX_FACE_BINARY_BYTES } from './frame-wire.js'
import { isVideo } from './media-task-policy.js'
import { type FileWithAccount, previewSourceUnchanged } from './still-preview-source.js'
import { type PreviewEdge, unavailable } from './preview-policy.js'

export type PreviewDispatch = typeof dispatch
export type RemotePreviewOptions = {
  file: FileWithAccount
  task: string
  mimeType: string
  edge: PreviewEdge
  singleFrame: boolean
  adaptiveFace?: boolean
  signal: AbortSignal
  authorize: () => Promise<boolean>
  dispatch?: PreviewDispatch
  recoveryPin?: string | null
}
export type WebpReceipt = { key: string; bytes: number; digest: string; mime: 'image/webp' }
export type PreviewFrame = WebpReceipt & { timestampMs: number }
type Receipts = Parameters<NonNullable<Parameters<PreviewDispatch>[0]['readReceipts']>>[0]
const frame = z.strictObject({ file: z.string(), timestampMs: z.int().nonnegative() })
const manifest = z.strictObject({
  frames: z.array(frame).min(1).max(MAX_ADAPTIVE_FACE_FRAMES),
  adaptiveFace: z.literal(true).optional(), reachableDisplays: z.int().positive().optional(),
})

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
    if (file !== `frame-${index}.webp` || timestampMs < previous) throw unavailable()
    const receipt = await webpReceipt(context, { name: file, maxBytes: Math.min(MAX_PREVIEW_BYTES, remaining) })
    frames.push({ ...receipt, timestampMs })
    previous = timestampMs
    remaining -= receipt.bytes
  }
  return frames
}

export async function remotePreviewFrames(options: RemotePreviewOptions): Promise<PreviewFrame[]> {
  const { file, mimeType, task, edge, singleFrame, signal, recoveryPin } = options
  const size = recoveryPin != null
    ? (await pinnedRecoveryPresentation(file, recoveryPin)).bytes
    : Number(file.sizeBytes)
  const video = isVideo(mimeType)
  const pinnedCurrent = async () => {
    if (recoveryPin == null) return true
    try {
      await pinnedRecoveryPresentation(file, recoveryPin)
      return true
    } catch {
      return false
    }
  }
  const check = async () => !signal.aborted && await options.authorize() &&
    await previewSourceUnchanged(file) && await pinnedCurrent()
  if (file.provider !== 's3' || !await check()) throw unavailable()
  let frames: PreviewFrame[] | undefined
  await (options.dispatch ?? dispatch)({
    task: 'ai.preview', userId: file.userId, signal, check,
    sourceRef: { id: file.id, size, version: sourceVersion(file),
      ...(recoveryPin != null ? { recoveryPin } : {}) },
    ...(video ? { rangeSource: { size } } : {}),
    params: { mediaTask: task, edge, mimeType, singleFrame, adaptiveFace: options.adaptiveFace ?? false,
      ...(video ? { inputMode: 'range', sizeBytes: size } : {}) },
    readReceipts: async context => { frames = await receipts(context, options); return {} },
  })
  if (!frames || !await check()) throw unavailable()
  return frames
}
