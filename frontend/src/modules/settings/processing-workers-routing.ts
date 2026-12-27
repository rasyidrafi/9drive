import {
  compressionRoutingChoices,
  compressionRoutingDescription,
  compressionRoutingModes,
} from './compression-routing.ts'
import {
  BUILTIN_PROCESSING_WORKER_ID,
  processingTaskLabel,
  processingTasks,
  readPlainRecord,
  type ProcessingRegistryWorker,
  type ProcessingTask,
} from './processing-workers.ts'

export const processingRoutingModes = compressionRoutingModes
export type ProcessingRoutingMode = (typeof processingRoutingModes)[number]
export const processingRoutingChoices = compressionRoutingChoices

export function processingRoutingDescription(mode: ProcessingRoutingMode): string {
  return compressionRoutingDescription(mode)
}

const DEFAULT_ROUTING_MODE = 'builtin-only' as const
const SPECIFIC_ROUTING_MODE = 'specific' as const

export type ProcessingRoutingRule = {
  mode: ProcessingRoutingMode
  workerId?: string
}

export type ProcessingRouting = Record<ProcessingTask, ProcessingRoutingRule>
export type ProcessingRoutingResponse = { routing: ProcessingRouting }
export type ProcessingRoutingWorkerOption = {
  id: string
  name: string
  unavailable: boolean
}

function isProcessingRoutingMode(value: unknown): value is ProcessingRoutingMode {
  return processingRoutingModes.some((mode) => mode === value)
}

function parseRoutingRule(value: unknown): ProcessingRoutingRule | null {
  const record = readPlainRecord(value)
  if (record === null) return null
  const { mode, workerId } = record
  if (!isProcessingRoutingMode(mode)) return null
  if (mode === SPECIFIC_ROUTING_MODE) {
    if (typeof workerId !== 'string' || workerId.trim() === '') return null
    return { mode, workerId: workerId.trim() }
  }
  return { mode }
}

export function createDefaultProcessingRouting(): ProcessingRouting {
  const routing = {} as ProcessingRouting
  for (const task of processingTasks) routing[task] = { mode: DEFAULT_ROUTING_MODE }
  return routing
}

export function parseProcessingRoutingResponse(value: unknown): ProcessingRouting | null {
  const record = readPlainRecord(value)
  if (record === null) return null
  const routing = readPlainRecord(record.routing)
  if (routing === null) return null
  const parsed = createDefaultProcessingRouting()
  for (const task of processingTasks) {
    const raw: unknown = Object.getOwnPropertyDescriptor(routing, task)?.value
    if (raw === undefined || raw === null) continue
    const rule = parseRoutingRule(raw)
    if (rule === null) return null
    parsed[task] = rule
  }
  return parsed
}

function normalizedRoutingRule(rule: ProcessingRoutingRule): ProcessingRoutingRule {
  if (rule.mode !== SPECIFIC_ROUTING_MODE) return { mode: rule.mode }
  const workerId = rule.workerId?.trim() ?? ''
  return workerId === ''
    ? { mode: SPECIFIC_ROUTING_MODE }
    : { mode: SPECIFIC_ROUTING_MODE, workerId }
}

export function buildProcessingRoutingPayload(routing: ProcessingRouting): ProcessingRouting {
  const payload = createDefaultProcessingRouting()
  for (const task of processingTasks) payload[task] = normalizedRoutingRule(routing[task])
  return payload
}

export function isProcessingRoutingDirty(
  draft: ProcessingRouting,
  saved: ProcessingRouting,
): boolean {
  const draftPayload = buildProcessingRoutingPayload(draft)
  const savedPayload = buildProcessingRoutingPayload(saved)
  return processingTasks.some((task) => {
    const draftRule = draftPayload[task]
    const savedRule = savedPayload[task]
    if (draftRule.mode !== savedRule.mode) return true
    return (
      draftRule.mode === SPECIFIC_ROUTING_MODE && draftRule.workerId !== savedRule.workerId
    )
  })
}

export function processingRoutingWorkerOptions({
  workers,
  task,
  selectedWorkerId = '',
}: {
  workers: readonly ProcessingRegistryWorker[]
  task: ProcessingTask
  selectedWorkerId?: string
}): ProcessingRoutingWorkerOption[] {
  const eligible = workers
    .filter((worker) => worker.id !== BUILTIN_PROCESSING_WORKER_ID)
    .filter((worker) => worker.status !== 'revoked')
    .filter(
      (worker) => worker.processing?.grants.includes(task),
    )
    .map((worker) => ({
      id: worker.id,
      name: worker.name,
      unavailable: false,
    }))
  if (
    selectedWorkerId === '' ||
    eligible.some((option) => option.id === selectedWorkerId)
  ) {
    return eligible
  }
  const name =
    selectedWorkerId === BUILTIN_PROCESSING_WORKER_ID
      ? 'Built-in worker is not available for specific routing'
      : `${selectedWorkerId} (unavailable)`
  return [...eligible, { id: selectedWorkerId, name, unavailable: true }]
}

export function validateProcessingRoutingDraft({
  draft,
  workers,
}: {
  draft: ProcessingRouting
  workers: readonly ProcessingRegistryWorker[]
}): ProcessingRouting | string {
  const normalized = buildProcessingRoutingPayload(draft)
  for (const task of processingTasks) {
    const rule = normalized[task]
    if (rule.mode !== SPECIFIC_ROUTING_MODE) continue
    const label = processingTaskLabel(task)
    if (
      rule.workerId === undefined ||
      rule.workerId === '' ||
      rule.workerId === BUILTIN_PROCESSING_WORKER_ID
    ) {
      return `Choose an external worker for ${label}.`
    }
    const options = processingRoutingWorkerOptions({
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

export function withProcessingRoutingMode({
  draft,
  task,
  mode,
}: {
  draft: ProcessingRouting
  task: ProcessingTask
  mode: ProcessingRoutingMode
}): ProcessingRouting {
  const current = draft[task]
  const next: ProcessingRoutingRule =
    mode === SPECIFIC_ROUTING_MODE
      ? { mode, workerId: current.workerId ?? '' }
      : { ...current, mode }
  const updated: ProcessingRouting = { ...draft }
  updated[task] = next
  return updated
}

export function withProcessingRoutingWorker({
  draft,
  task,
  workerId,
}: {
  draft: ProcessingRouting
  task: ProcessingTask
  workerId: string
}): ProcessingRouting {
  const updated: ProcessingRouting = { ...draft }
  updated[task] = { mode: SPECIFIC_ROUTING_MODE, workerId }
  return updated
}
