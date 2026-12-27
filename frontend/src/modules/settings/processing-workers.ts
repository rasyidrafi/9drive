export const processingTasks = [
  'image.rendition',
  'video.rendition',
  'video.frame',
  'ai.preview',
  'people.thumbnail',
  'people.grouping',
] as const
export type ProcessingTask = (typeof processingTasks)[number]

export const processingTaskLabels: Record<ProcessingTask, string> = {
  'image.rendition': 'Image renditions',
  'video.rendition': 'Video renditions',
  'video.frame': 'Video frame extraction',
  'ai.preview': 'AI previews',
  'people.thumbnail': 'People thumbnails',
  'people.grouping': 'People merge proposals',
}
const processingTaskLabelMap = new Map(Object.entries(processingTaskLabels))

const ORIGINAL_ACCESS = 'original' as const
const FACE_ACCESS = 'face' as const

export type ProcessingTaskAccessKind = typeof ORIGINAL_ACCESS | typeof FACE_ACCESS

export const processingTaskAccessKinds: Record<ProcessingTask, ProcessingTaskAccessKind> = {
  'image.rendition': ORIGINAL_ACCESS,
  'video.rendition': ORIGINAL_ACCESS,
  'video.frame': ORIGINAL_ACCESS,
  'ai.preview': ORIGINAL_ACCESS,
  'people.thumbnail': FACE_ACCESS,
  'people.grouping': FACE_ACCESS,
}
const processingTaskAccessMap = new Map<string, ProcessingTaskAccessKind>(
  Object.entries(processingTaskAccessKinds),
)

export const processingTaskDescriptions: Record<ProcessingTask, string> = {
  'image.rendition': 'Read original images to generate renditions.',
  'video.rendition': 'Read original videos to generate renditions.',
  'video.frame': 'Read original videos to extract requested frames.',
  'ai.preview': 'Read original media to generate bounded AI previews.',
  'people.thumbnail': 'Receive face data to generate people thumbnails.',
  'people.grouping': 'Receive face data to propose people merges; final decisions remain internal.',
}
const processingTaskDescriptionMap = new Map(Object.entries(processingTaskDescriptions))
const processingTaskSet = new Set<string>(processingTasks)

export const BUILTIN_PROCESSING_WORKER_ID = 'builtin'
export const MAX_PROCESSING_WORKER_NAME_LENGTH = 80
export const processingRegistryPath = '/system/workers'
export const processingWorkersPath = '/system/workers/processing'
export const processingRoutingPath = '/system/workers/processing/routing'

const DEFAULT_PROCESSING_CONCURRENCY = 1
const MAX_PROCESSING_FACT_ENTRIES = 24
const MAX_PROCESSING_FACT_KEY_LENGTH = 60
const MAX_PROCESSING_FACT_VALUE_LENGTH = 160

export function isProcessingTask(value: unknown): value is ProcessingTask {
  return typeof value === 'string' && processingTaskSet.has(value)
}

export function processingTaskLabel(task: string): string {
  return processingTaskLabelMap.get(task) ?? task
}

export function processingTaskDescription(task: string): string {
  return processingTaskDescriptionMap.get(task) ?? ''
}

export function processingTaskAccessKind(task: string): ProcessingTaskAccessKind | null {
  return processingTaskAccessMap.get(task) ?? null
}

export function processingTaskAccessLabel(kind: ProcessingTaskAccessKind): string {
  return kind === FACE_ACCESS ? 'Face data' : 'Original media'
}

export function formatProcessingTasks(tasks: readonly string[]): string {
  return tasks.length ? tasks.map(processingTaskLabel).join(', ') : 'No processing tasks'
}

export function processingTaskAccessSummary(tasks: readonly string[]): string {
  let hasOriginal = false
  let hasFace = false
  for (const task of tasks) {
    const kind = processingTaskAccessMap.get(task)
    if (kind === ORIGINAL_ACCESS) hasOriginal = true
    if (kind === FACE_ACCESS) hasFace = true
  }
  if (hasOriginal && hasFace) return 'original media and face data'
  if (hasOriginal) return 'original media'
  if (hasFace) return 'face data'
  return ''
}

export function processingWorkerRevokePath(workerId: string): string {
  return `/system/workers/processing/${encodeURIComponent(workerId)}/revoke`
}

export type ProcessingWorkerDraft = {
  name: string
  tasks: ProcessingTask[]
  trusted: boolean
}

export type ProcessingWorkerConfig = {
  name: string
  tasks: ProcessingTask[]
  trusted: true
}

export function validateProcessingWorkerDraft(draft: {
  name: string
  tasks: readonly string[]
  trusted: boolean
}): ProcessingWorkerConfig | string {
  const name = draft.name.trim()
  if (name === '' || name.length > MAX_PROCESSING_WORKER_NAME_LENGTH) {
    return 'Enter a worker name between 1 and 80 characters.'
  }
  const requested = new Set(draft.tasks)
  const tasks = processingTasks.filter((task) => requested.has(task))
  if (tasks.length === 0) return 'Choose at least one processing task.'
  if (!draft.trusted) {
    const access = processingTaskAccessSummary(tasks)
    return access === ''
      ? 'Confirm that you trust this worker before registering it.'
      : `Confirm that you trust this worker and approve access to sensitive ${access}.`
  }
  return { name, tasks, trusted: true }
}

export function readPlainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

export function readOptionalTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? value : null
}

export function readUniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const result = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (trimmed !== '') result.add(trimmed)
  }
  return [...result]
}

export function readProcessingTaskList(value: unknown): ProcessingTask[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter(isProcessingTask))]
}

export function readPositiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback
}

export type ProcessingWorkerState = {
  grants: string[]
  advertisedTasks: string[]
  online: boolean
  heartbeatAt: string | null
  concurrency: number
  resources: Record<string, unknown> | null
  capabilities: Record<string, unknown> | null
}

export type ProcessingRegistryWorker = {
  id: string
  name: string
  status: string
  managed: boolean
  createdAt: string | null
  lastSeenAt: string | null
  processing: ProcessingWorkerState | null
}

export type ProcessingRegistry = {
  builtin: {
    processing: ProcessingWorkerState | null
  }
  workers: ProcessingRegistryWorker[]
  readiness: WorkerReadiness | null
}

export type WorkerReadiness = {
  mode: 'hybrid' | 'builtin-only' | 'external-only'
  tasks: { task: string; ready: boolean; reason: string | null }[]
}

function parseReadyTask(value: unknown): WorkerReadiness['tasks'][number] | null {
  const entry = readPlainRecord(value)
  if (entry === null || typeof entry.task !== 'string' || entry.task.trim() === '') return null
  if (typeof entry.ready !== 'boolean' || (entry.reason !== null && typeof entry.reason !== 'string')) return null
  return { task: entry.task, ready: entry.ready, reason: entry.reason }
}

function parseWorkerReadiness(value: unknown): WorkerReadiness | null {
  const record = readPlainRecord(value)
  if (record === null || !Array.isArray(record.tasks)) return null
  const { mode } = record
  if (mode !== 'hybrid' && mode !== 'builtin-only' && mode !== 'external-only') return null
  const tasks = new Map<string, WorkerReadiness['tasks'][number]>()
  for (const candidate of record.tasks) {
    const entry = parseReadyTask(candidate)
    if (!entry || tasks.has(entry.task)) return null
    tasks.set(entry.task, entry)
  }
  return { mode, tasks: [...tasks.values()] }
}

function normalizeProcessingState(value: unknown): ProcessingWorkerState | null {
  const record = readPlainRecord(value)
  if (record === null) return null
  const advertisedSource = record.advertisedTasks ?? record.tasks
  return {
    grants: readProcessingTaskList(record.grants),
    advertisedTasks: readProcessingTaskList(advertisedSource),
    online: record.online === true,
    heartbeatAt: readOptionalTimestamp(record.heartbeatAt),
    concurrency: readPositiveInteger(record.concurrency, DEFAULT_PROCESSING_CONCURRENCY),
    resources: readPlainRecord(record.resources),
    capabilities: readPlainRecord(record.capabilities),
  }
}

function normalizeBuiltinProcessing(value: unknown): ProcessingWorkerState | null {
  const state = normalizeProcessingState(value)
  if (state === null) return null
  return {
    ...state,
    grants: state.grants.length > 0 ? state.grants : state.advertisedTasks,
  }
}

function parseProcessingRegistryWorker(value: unknown): ProcessingRegistryWorker | null {
  const record = readPlainRecord(value)
  if (record === null) return null
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (id === '') return null
  const rawName = typeof record.name === 'string' ? record.name.trim() : ''
  const rawStatus = typeof record.status === 'string' ? record.status.trim() : ''
  return {
    id,
    name: rawName === '' ? id : rawName,
    status: rawStatus === '' ? 'active' : rawStatus,
    managed: record.managed === true,
    createdAt: readOptionalTimestamp(record.createdAt),
    lastSeenAt: readOptionalTimestamp(record.lastSeenAt),
    processing: normalizeProcessingState(record.processing),
  }
}

export function parseProcessingRegistryResponse(value: unknown): ProcessingRegistry | null {
  const record = readPlainRecord(value)
  if (record === null || !Array.isArray(record.workers)) return null
  const builtin = readPlainRecord(record.builtin)
  const builtinProcessing =
    builtin === null ? null : normalizeBuiltinProcessing(builtin.processing)
  const workers = record.workers
    .map(parseProcessingRegistryWorker)
    .filter((worker): worker is ProcessingRegistryWorker => worker !== null)
  return {
    builtin: { processing: builtinProcessing },
    workers,
    readiness: parseWorkerReadiness(record.readiness),
  }
}

export function processingWorkerOnline(
  worker: Pick<ProcessingRegistryWorker, 'status' | 'processing'>,
): boolean {
  return worker.status === 'active' && worker.processing !== null && worker.processing.online
}

export function processingWorkerStatusLabel(status: string): string {
  if (status === 'active') return 'Active'
  if (status === 'paused') return 'Paused'
  if (status === 'revoked') return 'Revoked'
  return status
}

export function processingDashboardWorkers(registry: ProcessingRegistry): {
  builtin: ProcessingWorkerState | null
  external: ProcessingRegistryWorker[]
} {
  const builtinRow = registry.workers.find(
    (worker) => worker.id === BUILTIN_PROCESSING_WORKER_ID,
  )
  return {
    builtin: registry.builtin.processing ?? builtinRow?.processing ?? null,
    external: registry.workers.filter(
      (worker) =>
        worker.id !== BUILTIN_PROCESSING_WORKER_ID && worker.processing !== null,
    ),
  }
}

export type ProcessingFact = {
  key: string
  value: string
}

function clipText(value: string, limit: number): string {
  const trimmed = value.trim()
  if (trimmed.length <= limit) return trimmed
  return `${trimmed.slice(0, limit - 1)}…`
}

function scalarFactValue(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() === '' ? null : value.trim()
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  return null
}

function objectFactText(value: unknown): string | null {
  try {
    const text: unknown = JSON.stringify(value)
    return typeof text === 'string' ? text : null
  } catch {
    return null
  }
}

function structuredFactValue(value: unknown): string | null {
  if (Array.isArray(value)) {
    if (value.length === 0) return 'None'
    const parts = value
      .map((entry) => scalarFactValue(entry) ?? objectFactText(entry))
      .filter((part): part is string => part !== null)
    return parts.length > 0 ? parts.join(', ') : null
  }
  if (typeof value === 'object' && value !== null) return objectFactText(value)
  return null
}

export function formatProcessingFactValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  const scalar = scalarFactValue(value)
  if (scalar !== null) return clipText(scalar, MAX_PROCESSING_FACT_VALUE_LENGTH)
  const structured = structuredFactValue(value)
  if (structured === null || structured === '') return '—'
  return clipText(structured, MAX_PROCESSING_FACT_VALUE_LENGTH)
}

export function processingFactEntries(
  value: Record<string, unknown> | null,
): ProcessingFact[] {
  if (value === null) return []
  return Object.entries(value)
    .slice(0, MAX_PROCESSING_FACT_ENTRIES)
    .map(([key, entry]) => {
      const label = clipText(key, MAX_PROCESSING_FACT_KEY_LENGTH)
      return {
        key: label === '' ? '—' : label,
        value: formatProcessingFactValue(entry),
      }
    })
}
