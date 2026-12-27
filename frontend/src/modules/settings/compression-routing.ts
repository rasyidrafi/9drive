import {
  BUILTIN_COMPRESSION_WORKER_ID,
  type CompressionTask,
  type CompressionWorker,
  compressionTaskLabel,
  compressionTasks,
} from './compression.ts'

const IMAGE_TASK = 'image.compress' as const
const VIDEO_TASK = 'video.compress' as const
const SPECIFIC_MODE = 'specific' as const

export const compressionRoutingModes = [
  'automatic',
  'prefer-builtin',
  'prefer-external',
  'builtin-only',
  'external-only',
  SPECIFIC_MODE,
] as const
export type CompressionRoutingMode = (typeof compressionRoutingModes)[number]

export type CompressionRoutingChoice = {
  value: CompressionRoutingMode
  label: string
  description: string
}

export const compressionRoutingChoices: readonly CompressionRoutingChoice[] = [
  {
    value: 'automatic',
    label: 'Automatic',
    description: 'Choose any eligible worker with available capacity.',
  },
  {
    value: 'prefer-builtin',
    label: 'Prefer built-in',
    description:
      'Try the built-in worker first. External workers can take the job when it is busy or offline.',
  },
  {
    value: 'prefer-external',
    label: 'Prefer external',
    description:
      'Try external workers first. The built-in worker can take over if no external worker is available.',
  },
  {
    value: 'builtin-only',
    label: 'Built-in only',
    description:
      'Built-in worker only. Jobs wait until it is online; external workers are not used.',
  },
  {
    value: 'external-only',
    label: 'External only',
    description:
      'External workers only. Jobs wait until a matching external worker is online; the built-in worker is not used.',
  },
  {
    value: SPECIFIC_MODE,
    label: 'Specific external worker',
    description:
      'Only the selected external worker. Jobs wait until that worker is online; other workers are not used.',
  },
]

export function compressionRoutingDescription(mode: CompressionRoutingMode): string {
  return compressionRoutingChoices.find((choice) => choice.value === mode)?.description ?? ''
}

export type CompressionRoutingRule = {
  mode: CompressionRoutingMode
  workerId?: string
}

export type CompressionRouting = Record<CompressionTask, CompressionRoutingRule>
export type CompressionRoutingResponse = { routing: CompressionRouting }
export type CompressionRoutingWorkerOption = {
  id: string
  name: string
  unavailable: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function isCompressionRoutingMode(value: unknown): value is CompressionRoutingMode {
  return compressionRoutingModes.some((mode) => mode === value)
}

function parseRoutingRule(value: unknown): CompressionRoutingRule | null {
  if (!isRecord(value)) return null
  const { mode, workerId } = value
  if (!isCompressionRoutingMode(mode)) return null
  if (mode === SPECIFIC_MODE) {
    if (typeof workerId !== 'string' || workerId.trim() === '') return null
    return { mode, workerId: workerId.trim() }
  }
  return { mode }
}

export function parseCompressionRoutingResponse(value: unknown): CompressionRouting | null {
  if (!isRecord(value)) return null
  const { routing } = value
  if (!isRecord(routing)) return null
  const image = parseRoutingRule(routing['image.compress'])
  const video = parseRoutingRule(routing['video.compress'])
  if (image === null || video === null) return null
  return { [IMAGE_TASK]: image, [VIDEO_TASK]: video }
}

function normalizedRoutingRule(rule: CompressionRoutingRule): CompressionRoutingRule {
  if (rule.mode !== SPECIFIC_MODE) return { mode: rule.mode }
  const workerId = rule.workerId?.trim() ?? ''
  return workerId === '' ? { mode: SPECIFIC_MODE } : { mode: SPECIFIC_MODE, workerId }
}

export function buildCompressionRoutingPayload(routing: CompressionRouting): CompressionRouting {
  return {
    [IMAGE_TASK]: normalizedRoutingRule(routing['image.compress']),
    [VIDEO_TASK]: normalizedRoutingRule(routing['video.compress']),
  }
}

export function compressionRoute(routing: CompressionRouting, task: CompressionTask) {
  return task === IMAGE_TASK ? routing['image.compress'] : routing['video.compress']
}

export function isCompressionRoutingDirty(
  draft: CompressionRouting,
  saved: CompressionRouting,
): boolean {
  const draftPayload = buildCompressionRoutingPayload(draft)
  const savedPayload = buildCompressionRoutingPayload(saved)
  return compressionTasks.some((task) => {
    const draftRule = compressionRoute(draftPayload, task)
    const savedRule = compressionRoute(savedPayload, task)
    if (draftRule.mode !== savedRule.mode) return true
    return draftRule.mode === SPECIFIC_MODE && draftRule.workerId !== savedRule.workerId
  })
}

export function compressionRoutingWorkerOptions({
  workers,
  task,
  selectedWorkerId = '',
}: {
  workers: readonly CompressionWorker[]
  task: CompressionTask
  selectedWorkerId?: string
}): CompressionRoutingWorkerOption[] {
  const eligible = workers
    .filter((worker) => worker.id !== BUILTIN_COMPRESSION_WORKER_ID && worker.tasks.includes(task))
    .map((worker) => ({
      id: worker.id,
      name: worker.name,
      unavailable: false,
    }))
  if (selectedWorkerId === '' || eligible.some((option) => option.id === selectedWorkerId)) {
    return eligible
  }
  return [
    ...eligible,
    {
      id: selectedWorkerId,
      name:
        selectedWorkerId === BUILTIN_COMPRESSION_WORKER_ID
          ? 'Built-in worker is not available for specific routing'
          : `${selectedWorkerId} (unavailable)`,
      unavailable: true,
    },
  ]
}

export function validateCompressionRoutingDraft({
  draft,
  workers,
}: {
  draft: CompressionRouting
  workers: readonly CompressionWorker[]
}): CompressionRouting | string {
  const normalized = buildCompressionRoutingPayload(draft)
  for (const task of compressionTasks) {
    const rule = compressionRoute(normalized, task)
    if (rule.mode !== SPECIFIC_MODE) continue
    const label = compressionTaskLabel(task)
    if (rule.workerId === undefined || rule.workerId === '') {
      return `Choose an external worker for ${label}.`
    }
    if (rule.workerId === BUILTIN_COMPRESSION_WORKER_ID) {
      return `Choose an external worker for ${label}.`
    }
    const options = compressionRoutingWorkerOptions({
      workers,
      task,
      selectedWorkerId: rule.workerId,
    })
    if (!options.some((option) => option.id === rule.workerId && !option.unavailable)) {
      return `Choose an available external worker for ${label}.`
    }
  }
  return normalized
}

export function withCompressionRoutingMode({
  draft,
  task,
  mode,
}: {
  draft: CompressionRouting
  task: CompressionTask
  mode: CompressionRoutingMode
}): CompressionRouting {
  const current = compressionRoute(draft, task)
  const next: CompressionRoutingRule =
    mode === SPECIFIC_MODE
      ? { mode, workerId: current.workerId ?? '' }
      : { ...current, mode }
  if (task === IMAGE_TASK) return { ...draft, [IMAGE_TASK]: next }
  return { ...draft, [VIDEO_TASK]: next }
}

export function withCompressionRoutingWorker({
  draft,
  task,
  workerId,
}: {
  draft: CompressionRouting
  task: CompressionTask
  workerId: string
}): CompressionRouting {
  if (task === IMAGE_TASK) {
    return { ...draft, [IMAGE_TASK]: { mode: SPECIFIC_MODE, workerId } }
  }
  return { ...draft, [VIDEO_TASK]: { mode: SPECIFIC_MODE, workerId } }
}
