export type WorkerChoice = { workerId: string; profileId: string }
export type CompressionProfile = { id: string; title: string; description: string }
export type ProfileWorker = {
  id: string; name: string; online: boolean; paused: boolean; tasks: string[]; profiles?: CompressionProfile[]
}

export type CompressionMode = 'review' | 'replace'

export type CompressionPolicy = {
  workers?: ProfileWorker[]
  preferences?: WorkerChoice[]
  automatic: boolean
  imageMiB: number
  videoMiB: number
  mode: CompressionMode
}

export type CompressionQueueResult = {
  queued: number
  skipped: number
}

export type CompressionTarget =
  | { kind: 'file'; mimeType?: string; name: string; fileIds: string[] }
  | { kind: 'files'; fileIds: string[] }
  | { kind: 'folder'; name: string; folderIds: string[] }

export type CompressionJobRequest = {
  fileIds: string[]
  folderIds: string[]
  expectedMode: CompressionMode
}

export type CompressionModeNotice = {
  mode: CompressionMode
  title: string
  body: string
  confirmLabel: string
}

export function isCompressibleMime(mimeType?: string | null) {
  const normalized = mimeType?.trim().toLowerCase() ?? ''
  const type = normalized.split(';')[0].trim()
  return /^(image|video)\/[a-z0-9][a-z0-9.+_-]*$/.test(type) && !type.startsWith('image/svg')
}

export function canCompressFile(file: { mimeType?: string | null; compressed?: boolean }) {
  return file.compressed !== true && isCompressibleMime(file.mimeType)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function uniqueIds(ids: readonly string[]) {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const id of ids) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue
    seen.add(id)
    unique.push(id)
  }
  return unique
}

function isCompressionMode(value: unknown): value is CompressionMode {
  return value === 'review' || value === 'replace'
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function compressionJobRequest(
  target: CompressionTarget,
  mode: CompressionMode,
): CompressionJobRequest {
  if (!isCompressionMode(mode)) throw new Error('Compression mode is unavailable.')
  if (target.kind === 'folder') {
    const folderIds = uniqueIds(target.folderIds)
    if (folderIds.length === 0) throw new Error('Select a folder to compress.')
    return { fileIds: [], folderIds, expectedMode: mode }
  }
  const fileIds = uniqueIds(target.fileIds)
  if (fileIds.length === 0) throw new Error('Select a file to compress.')
  return { fileIds, folderIds: [], expectedMode: mode }
}

function isCompressionPolicy(value: unknown): value is CompressionPolicy {
  if (!isRecord(value)) return false
  return (
    typeof value.automatic === 'boolean' &&
    isNonNegativeNumber(value.imageMiB) &&
    isNonNegativeNumber(value.videoMiB) &&
    isCompressionMode(value.mode)
  )
}

export function parseCompressionPolicy(data: unknown): CompressionPolicy {
  const policy = isRecord(data) ? data.policy : undefined
  if (!isCompressionPolicy(policy)) {
    throw new Error('Compression settings are unavailable. Try again.')
  }
  return {
    ...(isRecord(data) && Array.isArray(data.workers) && data.workers.length ? { workers: data.workers as ProfileWorker[] } : {}),
    ...(Array.isArray(policy.preferences) ? { preferences: policy.preferences } : {}),
    automatic: policy.automatic,
    imageMiB: policy.imageMiB,
    videoMiB: policy.videoMiB,
    mode: policy.mode,
  }
}

export function parseCompressionQueueResult(data: unknown): CompressionQueueResult {
  if (
    !isRecord(data) ||
    typeof data.queued !== 'number' ||
    !Number.isInteger(data.queued) ||
    data.queued < 0 ||
    typeof data.skipped !== 'number' ||
    !Number.isInteger(data.skipped) ||
    data.skipped < 0
  ) {
    throw new Error('The compression queue did not confirm the request. Refresh and try again.')
  }
  return { queued: data.queued, skipped: data.skipped }
}

export type CompressionFetch = (path: string, options?: RequestInit) => Promise<unknown>

export async function loadCompressionPolicy(fetchJson: CompressionFetch, signal: AbortSignal) {
  const data = await fetchJson('/compression', { signal, cache: 'no-store' })
  return parseCompressionPolicy(data)
}

export type CompressionQueueOptions = {
  override?: WorkerChoice
  target: CompressionTarget
  mode: CompressionMode
}

export async function queueCompressionJobs(
  fetchJson: CompressionFetch,
  { target, mode, override }: CompressionQueueOptions,
) {
  const request = compressionJobRequest(target, mode)
  const data = await fetchJson('/compression/jobs', {
    method: 'POST',
    body: JSON.stringify(override ? { ...request, override } : request),
  })
  return parseCompressionQueueResult(data)
}

export function compressionTargetCopy(target: CompressionTarget) {
  if (target.kind === 'file') {
    return {
      title: 'Compress file',
      description: target.name,
      scope:
        'This file is queued only if it is a supported image or video. Unsupported formats and files without a smaller output are skipped.',
    }
  }
  if (target.kind === 'folder') {
    return {
      title: 'Compress folder',
      description: target.name,
      scope:
        'Supported images and videos in this folder and its subfolders are queued. Other files are skipped.',
    }
  }
  const count = uniqueIds(target.fileIds).length
  return {
    title: 'Compress files',
    description: `${count} selected ${count === 1 ? 'file' : 'files'}`,
    scope: 'Supported images and videos in your selection are queued. Other files are skipped.',
  }
}

export function compressionModeNotice(
  policy: Pick<CompressionPolicy, 'mode'>,
): CompressionModeNotice {
  if (policy.mode === 'replace') {
    return {
      mode: 'replace',
      title: 'Automatic replacement is on',
      body: 'When compression succeeds and passes verification, the originals will be replaced automatically. Original files are permanently deleted and cannot be restored from Trash.',
      confirmLabel: 'Queue automatic replacement',
    }
  }
  return {
    mode: 'review',
    title: 'Review before replacing',
    body: 'Compressed versions wait in review and your originals stay in place until you choose Replace. Unreviewed outputs are discarded after 7 days.',
    confirmLabel: 'Queue for review',
  }
}

export function compressionPolicySummary(policy: CompressionPolicy) {
  if (!policy.automatic)
    return 'Automatic upload processing is off. This request only queues the files you choose.'
  return `Automatic upload processing is on for images above ${policy.imageMiB} MiB and videos above ${policy.videoMiB} MiB.`
}

export function formatCompressionQueueResult({ queued, skipped }: CompressionQueueResult) {
  if (queued === 0) {
    if (skipped === 0) return 'No files were queued for compression.'
    return `No files queued; ${skipped} ${skipped === 1 ? 'file was' : 'files were'} skipped.`
  }
  const queuedText = `${queued} ${queued === 1 ? 'file' : 'files'} queued for compression`
  if (skipped === 0) return `${queuedText}.`
  return `${queuedText}; ${skipped} ${skipped === 1 ? 'file' : 'files'} skipped.`
}
