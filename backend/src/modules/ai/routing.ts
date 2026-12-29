import { tasks, type Task } from './tasks.js'

const externalMode = 'external-only' as const
export const routingModes = [externalMode, 'specific'] as const

export type RoutingMode = (typeof routingModes)[number]
export type RoutingRule = { mode: RoutingMode; workerId?: string }
export type RoutingMap = Partial<Record<Task, RoutingRule>>
export type ResolvedRouting = Record<Task, RoutingRule>

export const MAX_ROUTING_WORKER_ID_LENGTH = 48
const specificMode = 'specific' as const
const canonicalTasks: readonly Task[] = tasks
const canonicalTaskSet = new Set<string>(canonicalTasks)

export const DEFAULT_ROUTING: ResolvedRouting = {
  'image.classification': { mode: externalMode },
  'image.embedding': { mode: externalMode },
  'face.analysis': { mode: externalMode },
  'image.object_detection': { mode: externalMode },
  'image.ocr': { mode: externalMode },
  'image.caption': { mode: externalMode },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRoutingMode(value: unknown): value is RoutingMode {
  return routingModes.some((mode) => mode === value)
}

function parseRule(value: unknown): RoutingRule | null {
  if (!isRecord(value)) return null
  const { mode, workerId } = value
  if (!isRoutingMode(mode)) return null
  if (mode === specificMode) {
    if (
      typeof workerId !== 'string' ||
      workerId.length === 0 ||
      workerId.length > MAX_ROUTING_WORKER_ID_LENGTH
    ) {
      return null
    }
    return { mode, workerId }
  }
  return workerId === undefined ? { mode } : null
}

export function parseStoredRouting(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string' || value.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function parseRoutingRecord(record: Record<string, unknown>): RoutingMap {
  const result: RoutingMap = {}
  for (const task of canonicalTasks) {
    const rule = parseRule(Object.getOwnPropertyDescriptor(record, task)?.value)
    if (rule !== null) result[task] = rule
  }
  return result
}

export function parseRouting(value: unknown): RoutingMap {
  return parseRoutingRecord(parseStoredRouting(value))
}

export function resolveRouting(map: RoutingMap): ResolvedRouting {
  const result: ResolvedRouting = { ...DEFAULT_ROUTING }
  for (const task of canonicalTasks) {
    const rule = map[task]
    if (rule !== undefined) result[task] = rule
  }
  return result
}

export function routeForTask(routing: ResolvedRouting, task: string): RoutingRule {
  if (!canonicalTaskSet.has(task)) return { mode: externalMode }
  return routing[task as Task]
}

export function externalMayClaim(rule: RoutingRule, workerId: string): boolean {
  return rule.mode !== 'specific' || rule.workerId === workerId
}

export function mergeRoutingRecord({
  stored,
  patch,
}: {
  stored: Record<string, unknown>
  patch: RoutingMap
}): { routing: ResolvedRouting; record: Record<string, unknown> } {
  const applied: RoutingMap = {}
  const record: Record<string, unknown> = { ...stored }
  for (const task of canonicalTasks) {
    const rule = patch[task]
    if (rule === undefined) continue
    applied[task] = rule
    record[task] = rule
  }
  const routing = resolveRouting({ ...parseRoutingRecord(stored), ...applied })
  return { routing, record }
}
