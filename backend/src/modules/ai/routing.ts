import { profileId } from './profiles.js'
import { z } from 'zod'
import { grantSchema, isModelAgnostic, tasks, type Grant, type Task } from './tasks.js'

export const routingModes = [
  'automatic',
  'prefer-builtin',
  'prefer-external',
  'builtin-only',
  'external-only',
  'specific',
] as const

export type RoutingMode = (typeof routingModes)[number]
export type RoutingRule = { mode: RoutingMode; workerId?: string }
export type RoutingMap = Partial<Record<Task, RoutingRule>>
export type ResolvedRouting = Record<Task, RoutingRule>

export const MAX_ROUTING_WORKER_ID_LENGTH = 48
const specificMode = 'specific' as const
const canonicalTasks: readonly Task[] = tasks
const canonicalTaskSet = new Set<string>(canonicalTasks)

// WHY: Existing AI claims prefer neither worker class, so missing rules stay automatic.
export const DEFAULT_ROUTING: ResolvedRouting = {
  'image.classification': { mode: 'automatic' },
  'image.embedding': { mode: 'automatic' },
  'face.analysis': { mode: 'automatic' },
  'image.object_detection': { mode: 'automatic' },
  'image.ocr': { mode: 'automatic' },
  'image.caption': { mode: 'automatic' },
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
  if (!canonicalTaskSet.has(task)) return { mode: 'automatic' }
  return routing[task as Task]
}

export function isBuiltinAiWorker(worker: { managedKey?: string | null }): boolean {
  return worker.managedKey === 'cloud' || isLocalAiWorker(worker)
}

export function isLocalAiWorker(worker: { managedKey?: string | null }): boolean {
  return worker.managedKey?.startsWith('local:') === true
}

export function localWorkerKey(grant: Grant): string {
  return `local:${isModelAgnostic(grant.task) ? grant.task : profileId(grant)}`
}

const localGrantSchema = z.tuple([grantSchema])
export function managedLocalGrant(worker: { managedKey: string | null; grants: unknown }) {
  if (!isLocalAiWorker(worker)) return undefined
  const parsed = localGrantSchema.safeParse(worker.grants)
  if (!parsed.success) return undefined
  const [grant] = parsed.data
  return localWorkerKey(grant) === worker.managedKey ? grant : undefined
}

export function builtinMayClaim(rule: RoutingRule, builtinId?: string): boolean {
  if (rule.mode === 'external-only') return false
  if (rule.mode === specificMode) return builtinId !== undefined && rule.workerId === builtinId
  return true
}

export function externalMayClaim(rule: RoutingRule, workerId: string): boolean {
  if (rule.mode === 'builtin-only') return false
  if (rule.mode === specificMode) return rule.workerId === workerId
  return true
}

export function permitsWorker(
  rule: RoutingRule,
  worker: { id: string; builtin: boolean },
): boolean {
  return worker.builtin
    ? builtinMayClaim(rule, worker.id)
    : externalMayClaim(rule, worker.id)
}

export function builtinShouldYield(rule: RoutingRule): boolean {
  return rule.mode === 'prefer-external' || rule.mode === 'external-only'
}

export function defersToBuiltin(rule: RoutingRule): boolean {
  return rule.mode === 'prefer-builtin'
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
