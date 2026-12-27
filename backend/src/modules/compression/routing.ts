import type { CompressionTask } from './policy.js'

export const routingModes = [
  'automatic',
  'prefer-builtin',
  'prefer-external',
  'builtin-only',
  'external-only',
  'specific',
] as const

export type RoutingMode = typeof routingModes[number]
export type RoutingRule = { mode: RoutingMode; workerId?: string }
export type RoutingMap = Partial<Record<CompressionTask, RoutingRule>>
export type ResolvedRouting = { [task in CompressionTask]: RoutingRule }

export const builtinRoutingId = 'builtin'
export const MAX_ROUTING_WORKER_ID_LENGTH = 48
const specificMode = 'specific' as const

// WHY: Keep the historical external preference with built-in fallback when no per-task rule is saved.
export const DEFAULT_ROUTING: ResolvedRouting = {
  'image.compress': { mode: 'prefer-external' },
  'video.compress': { mode: 'prefer-external' },
}

function isRoutingMode(value: unknown): value is RoutingMode {
  return routingModes.some(mode => mode === value)
}

function parseRule(value: unknown): RoutingRule | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { mode, workerId } = value as Record<string, unknown>
  if (!isRoutingMode(mode)) return null
  if (mode === specificMode) {
    if (typeof workerId !== 'string' || workerId.length === 0 || workerId.length > MAX_ROUTING_WORKER_ID_LENGTH)
      return null
    return { mode, workerId }
  }
  return workerId === undefined ? { mode } : null
}

function parseJson(value: string): unknown {
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed
  } catch {
    return null
  }
}

export function parseRouting(value: unknown): RoutingMap {
  if (typeof value !== 'string' || value.trim() === '') return {}
  const parsed = parseJson(value)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const record = parsed as Record<string, unknown>
  const image = parseRule(record['image.compress'])
  const video = parseRule(record['video.compress'])
  return {
    ...(image && { 'image.compress': image }),
    ...(video && { 'video.compress': video }),
  }
}

export function resolveRouting(map: RoutingMap): ResolvedRouting {
  return {
    'image.compress': map['image.compress'] ?? DEFAULT_ROUTING['image.compress'],
    'video.compress': map['video.compress'] ?? DEFAULT_ROUTING['video.compress'],
  }
}

export function permitsWorker(rule: RoutingRule, worker: { id: string; builtin: boolean }): boolean {
  return worker.builtin ? builtinMayClaim(rule) : externalMayClaim(rule, worker.id)
}

export function builtinMayClaim(rule: RoutingRule): boolean {
  if (rule.mode === 'external-only') return false
  if (rule.mode === specificMode) return rule.workerId === builtinRoutingId
  return true
}

export function externalMayClaim(rule: RoutingRule, workerId: string): boolean {
  if (rule.mode === 'builtin-only') return false
  if (rule.mode === specificMode) return rule.workerId === workerId
  return true
}

export function builtinShouldYield(rule: RoutingRule): boolean {
  if (rule.mode === 'prefer-external' || rule.mode === 'external-only') return true
  if (rule.mode === specificMode) return rule.workerId !== builtinRoutingId
  // WHY: Automatic has no worker preference; both eligible workers may claim.
  return false
}

export function defersToBuiltin(rule: RoutingRule): boolean {
  return rule.mode === 'prefer-builtin'
}
