export const mediaTasks = ['image.thumbnail', 'video.thumbnail'] as const
export type MediaTask = (typeof mediaTasks)[number]

export const mediaTaskLabels: Record<MediaTask, string> = {
  'image.thumbnail': 'Image thumbnails',
  'video.thumbnail': 'Video thumbnails',
}

export const routingModes = ['external-only'] as const
export type RoutingMode = (typeof routingModes)[number] | `worker:${string}`

export const routingChoices: readonly { value: RoutingMode; label: string; description: string }[] = [
  { value: 'external-only', label: 'Any external worker', description: 'Jobs wait until a matching external worker is online.' },
]

export function routingDescription(mode: RoutingMode): string {
  if (mode.startsWith('worker:')) return 'Wait for this worker only. No fallback to other workers.'
  return routingChoices.find((choice) => choice.value === mode)?.description ?? ''
}

export type MediaPolicy = {
  imageEnabled: boolean
  videoEnabled: boolean
  imageRouting: RoutingMode
  videoRouting: RoutingMode
  backfillActive: boolean
}

export type MediaWorkerStatus = 'active' | 'paused' | 'revoked'

export const mediaWorkerStatusLabels: Record<MediaWorkerStatus, string> = {
  active: 'Active',
  paused: 'Paused',
  revoked: 'Revoked',
}

export type MediaWorker = {
  id: string
  name: string
  status: MediaWorkerStatus
  online: boolean
  grants: { task: MediaTask }[]
  lastSeenAt: string | null
  capacity: number
  formats: string[]
}

export type MediaJob = {
  id: string
  task: MediaTask
  status: string
  fileId: string
  fileName: string
  attempt: number
  workerId: string | null
  errorCode: string | null
  updatedAt: string
}

export type MediaOverview = {
  policy: MediaPolicy
  workers: MediaWorker[]
  counts: Record<string, number>
  outputBytes: number
  thumbnailBytes?: { images: string; videos: string; faces: string; total: string }
  faceThumbnailsEnabled?: boolean
  jobs: MediaJob[]
}

export type MediaWorkerRegistration = {
  worker: { id: string; name: string }
  token: string
}

export type PolicyPatch = Partial<
  Pick<MediaPolicy, 'imageEnabled' | 'videoEnabled' | 'imageRouting' | 'videoRouting'>
>
export type RoutingDraft = Pick<MediaPolicy, 'imageRouting' | 'videoRouting'>
export type AutomationDraft = Pick<MediaPolicy, 'imageEnabled' | 'videoEnabled'>

export type MediaWorkerDraft = {
  name: string
  tasks: MediaTask[]
  maxConcurrency: string
}

export type MediaWorkerConfig = {
  name: string
  tasks: MediaTask[]
  maxConcurrency: number
}

export function mediaWorkerActions(status: MediaWorkerStatus): MediaWorkerStatus[] {
  if (status === 'active') return ['paused', 'revoked']
  if (status === 'paused') return ['active', 'revoked']
  return []
}

export function mediaWorkerActionLabel(action: MediaWorkerStatus): string {
  if (action === 'paused') return 'Pause'
  if (action === 'active') return 'Resume'
  return 'Revoke'
}

const MAX_MEDIA_WORKER_NAME_LENGTH = 80
const MAX_MEDIA_WORKER_CONCURRENCY = 8

export function validateMediaWorkerDraft(draft: MediaWorkerDraft): MediaWorkerConfig | string {
  const name = draft.name.trim()
  if (!name || name.length > MAX_MEDIA_WORKER_NAME_LENGTH)
    return 'Enter a worker name between 1 and 80 characters.'
  const tasks = mediaTasks.filter((task) => draft.tasks.includes(task))
  if (!tasks.length) return 'Choose at least one thumbnail task.'
  const maxConcurrency = Number(draft.maxConcurrency)
  if (
    !Number.isInteger(maxConcurrency) ||
    maxConcurrency < 1 ||
    maxConcurrency > MAX_MEDIA_WORKER_CONCURRENCY
  ) {
    return 'Enter a concurrency limit from 1 to 8.'
  }
  return { name, tasks, maxConcurrency }
}

export function buildRoutingPatch(draft: RoutingDraft, saved: RoutingDraft): PolicyPatch {
  const patch: PolicyPatch = {}
  if (draft.imageRouting !== saved.imageRouting) patch.imageRouting = draft.imageRouting
  if (draft.videoRouting !== saved.videoRouting) patch.videoRouting = draft.videoRouting
  return patch
}

export function buildAutomationPatch(draft: AutomationDraft, saved: AutomationDraft): PolicyPatch {
  const patch: PolicyPatch = {}
  if (draft.imageEnabled !== saved.imageEnabled) patch.imageEnabled = draft.imageEnabled
  if (draft.videoEnabled !== saved.videoEnabled) patch.videoEnabled = draft.videoEnabled
  return patch
}

export function isRoutingDirty(draft: RoutingDraft, saved: RoutingDraft): boolean {
  return draft.imageRouting !== saved.imageRouting || draft.videoRouting !== saved.videoRouting
}

export function isAutomationDirty(draft: AutomationDraft, saved: AutomationDraft): boolean {
  return draft.imageEnabled !== saved.imageEnabled || draft.videoEnabled !== saved.videoEnabled
}

const jobStatusLabels = new Map(
  Object.entries({
    queued: 'Queued',
    leased: 'In progress',
    completed: 'Completed',
    succeeded: 'Completed',
    failed: 'Failed',
    superseded: 'Superseded',
  }),
)

export function jobStatusLabel(status: string): string {
  return jobStatusLabels.get(status) ?? status
}

const statusOrder = ['queued', 'leased', 'completed', 'failed']

function statusRank(status: string): number {
  const rank = statusOrder.indexOf(status)
  return rank === -1 ? statusOrder.length : rank
}

export function jobCountEntries(
  counts: Record<string, number>,
): { status: string; label: string; count: number }[] {
  return Object.entries(counts)
    .map(([status, count], index) => ({ status, count, index }))
    .sort(
      (first, second) =>
        statusRank(first.status) - statusRank(second.status) || first.index - second.index,
    )
    .map(({ status, count }) => ({ status, label: jobStatusLabel(status), count }))
}

// WHY: History pages use the shared frontend pager size.
export const mediaHistoryPageSize = 40

export const mediaJobStatuses = ['queued', 'leased', 'completed', 'failed', 'superseded'] as const
export type MediaJobStatus = (typeof mediaJobStatuses)[number]

export type MediaHistoryPage = {
  jobs: MediaJob[]
  total: number
  page: number
  counts: Record<string, number>
}

export type FaceThumbnail = {
  faceId: string
  fileId: string
  fileName: string
  personName: string | null
  sizeBytes: string
  completedAt: string
}

export type FaceThumbnailsPage = {
  total: number
  page: number
  thumbnails: FaceThumbnail[]
}

// WHY: Face crops page smaller than job history; the list shows newest first.
export const faceThumbnailsPageSize = 20

export function faceThumbnailsPath(options: { page?: number } = {}): string {
  const params = new URLSearchParams()
  params.set('page', String(options.page ?? 1))
  return `/system/media/face-thumbnails?${params}`
}

export function mediaJobsPath(options: { page?: number; status?: string; task?: string } = {}): string {
  const params = new URLSearchParams()
  if (options.status !== undefined && options.status !== '') params.set('status', options.status)
  if (options.task !== undefined && options.task !== '') params.set('task', options.task)
  params.set('page', String(options.page ?? 1))
  return `/system/media/jobs?${params}`
}

export function failedMediaJobCount({
  counts,
  jobs,
}: {
  counts: Partial<MediaOverview['counts']>
  jobs: MediaOverview['jobs']
}): number {
  return counts.failed ?? jobs.filter((job) => job.status === 'failed').length
}

const mediaDateFormatter = new Intl.DateTimeFormat('en', {
  dateStyle: 'medium',
  timeStyle: 'short',
})

export function formatMediaDate(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '—'
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? mediaDateFormatter.format(date) : '—'
}

export function formatMediaFormats(formats: readonly string[]): string {
  return formats.length ? formats.join(', ') : 'None reported'
}

export const MEDIA_CHANGED_EVENT = '9drive:media-changed'

export function notifyMediaChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(MEDIA_CHANGED_EVENT))
}
