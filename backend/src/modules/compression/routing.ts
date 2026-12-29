import type { CompressionTask } from './policy.js'

export const routingModes = [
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

export const DEFAULT_ROUTING: ResolvedRouting = {
  'image.compress': { mode: 'external-only' },
  'video.compress': { mode: 'external-only' },
}

function isRoutingMode(value: unknown): value is RoutingMode {
  return routingModes.some(mode => mode === value)
}

function validWorkerId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ROUTING_WORKER_ID_LENGTH && value !== builtinRoutingId
}

function parseRule(value: unknown): RoutingRule | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { mode, workerId } = value as Record<string, unknown>
  if (!isRoutingMode(mode)) return null
  if (mode === specificMode) {
    if (!validWorkerId(workerId))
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

export function externalMayClaim(rule: RoutingRule, workerId: string): boolean {
  if (!validWorkerId(workerId) || workerId === '00000000-0000-4000-8000-000000000002') return false
  return rule.mode === 'external-only' || rule.workerId === workerId
}
