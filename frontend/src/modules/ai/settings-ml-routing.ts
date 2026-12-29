import { taskOrder, type ImageWorker, type Task } from './machine-learning-workers.ts'
import { taskName } from './task-names.ts'

const SPECIFIC_MODE = 'specific' as const
const MAX_WORKER_ID_LENGTH = 48

export const aiRoutingModes = ['external-only', SPECIFIC_MODE] as const
export type AiRoutingMode = (typeof aiRoutingModes)[number]

export type AiRoutingRule = { mode: AiRoutingMode; workerId?: string }
export type AiRouting = Record<Task, AiRoutingRule>
export type AiRoutingResponse = { routing: AiRouting; tasks?: string[] }
export type AiRoutingWorkerOption = { id: string; name: string; unavailable: boolean }

export const aiRoutingChoices: readonly { value: AiRoutingMode; label: string; description: string }[] = [
  { value: 'external-only', label: 'Any external worker', description: 'Jobs wait until a matching external worker is online.' },
  { value: SPECIFIC_MODE, label: 'Specific external worker', description: 'Jobs wait until the selected worker is online; other workers are not used.' },
]

export function aiRoutingDescription(mode: AiRoutingMode): string {
  return aiRoutingChoices.find((choice) => choice.value === mode)?.description ?? ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isAiRoutingMode(value: unknown): value is AiRoutingMode {
  return aiRoutingModes.some((mode) => mode === value)
}

function parseRoutingRule(value: unknown): AiRoutingRule | null {
  if (!isRecord(value)) return null
  const { mode, workerId } = value
  if (!isAiRoutingMode(mode)) return null
  if (mode === SPECIFIC_MODE) {
    if (typeof workerId !== 'string' || workerId.trim() === '') return null
    return { mode, workerId: workerId.trim() }
  }
  return { mode }
}

export function parseAiRoutingResponse(value: unknown): AiRouting | null {
  if (!isRecord(value)) return null
  const { routing } = value
  if (!isRecord(routing)) return null
  const entries: [Task, AiRoutingRule][] = []
  for (const task of taskOrder) {
    const raw: unknown = Object.getOwnPropertyDescriptor(routing, task)?.value
    const rule = parseRoutingRule(raw)
    if (rule === null) return null
    entries.push([task, rule])
  }
  return Object.fromEntries(entries) as AiRouting
}

function normalizedRule(rule: AiRoutingRule): AiRoutingRule {
  if (rule.mode !== SPECIFIC_MODE) return { mode: rule.mode }
  const workerId = rule.workerId?.trim() ?? ''
  return workerId === '' ? { mode: SPECIFIC_MODE } : { mode: SPECIFIC_MODE, workerId }
}

export function buildAiRoutingPayload(routing: AiRouting): AiRouting {
  const entries: [Task, AiRoutingRule][] = taskOrder.map((task) => [
    task,
    normalizedRule(routing[task]),
  ])
  return Object.fromEntries(entries) as AiRouting
}

export function aiRoute(routing: AiRouting, task: Task): AiRoutingRule {
  return routing[task]
}

export function isAiRoutingDirty(draft: AiRouting, saved: AiRouting): boolean {
  const draftPayload = buildAiRoutingPayload(draft)
  const savedPayload = buildAiRoutingPayload(saved)
  return taskOrder.some((task) => {
    const draftRule = aiRoute(draftPayload, task)
    const savedRule = aiRoute(savedPayload, task)
    if (draftRule.mode !== savedRule.mode) return true
    return draftRule.mode === SPECIFIC_MODE && draftRule.workerId !== savedRule.workerId
  })
}

export function aiRoutingWorkerOptions({
  workers,
  task,
  selectedWorkerId = '',
}: {
  workers: readonly ImageWorker[]
  task: Task
  selectedWorkerId?: string
}): AiRoutingWorkerOption[] {
  const options: AiRoutingWorkerOption[] = []
  for (const worker of workers) {
    if (!['active', 'paused'].includes(worker.status)) continue
    if (!worker.grants.some((grant) => grant.task === task)) continue
    if (options.some((option) => option.id === worker.id)) continue
    options.push({ id: worker.id, name: worker.name, unavailable: false })
  }
  if (selectedWorkerId === '' || options.some((option) => option.id === selectedWorkerId)) {
    return options
  }
  return [
    ...options,
    {
      id: selectedWorkerId,
      name: `${selectedWorkerId} (unavailable)`,
      unavailable: true,
    },
  ]
}

export function validateAiRoutingDraft({
  draft,
  workers,
}: {
  draft: AiRouting
  workers: readonly ImageWorker[]
}): AiRouting | string {
  const normalized = buildAiRoutingPayload(draft)
  for (const task of taskOrder) {
    const rule = aiRoute(normalized, task)
    if (rule.mode !== SPECIFIC_MODE) continue
    const label = taskName(task)
    const workerId = rule.workerId ?? ''
    if (workerId === '' || workerId.length > MAX_WORKER_ID_LENGTH) {
      return `Choose a worker for ${label}.`
    }
    const options = aiRoutingWorkerOptions({
      workers,
      task,
      selectedWorkerId: workerId,
    })
    if (!options.some((option) => option.id === workerId && !option.unavailable)) {
      return `Choose an available worker for ${label}.`
    }
  }
  return normalized
}

export function withAiRoutingMode({
  draft,
  task,
  mode,
}: {
  draft: AiRouting
  task: Task
  mode: AiRoutingMode
}): AiRouting {
  const current = aiRoute(draft, task)
  const next: AiRoutingRule =
    mode === SPECIFIC_MODE ? { mode, workerId: current.workerId ?? '' } : { ...current, mode }
  return { ...draft, [task]: next }
}

export function withAiRoutingWorker({
  draft,
  task,
  workerId,
}: {
  draft: AiRouting
  task: Task
  workerId: string
}): AiRouting {
  return { ...draft, [task]: { mode: SPECIFIC_MODE, workerId } }
}
