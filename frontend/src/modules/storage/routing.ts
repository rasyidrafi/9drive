import { apiFetch } from '@/lib/api'

export type RoutingMode = 'most_available' | 'round_robin' | 'priority'
export type RoutingPolicy = { mode: RoutingMode; priorityAccountIds: string[] }

export const modeDescription: Record<RoutingMode, string> = {
  most_available: 'Prefer uncapped S3 storage, then S3 accounts with the most available space.',
  round_robin: 'Rotate through eligible S3 accounts in the configured order.',
  priority: 'Use S3 priority order, skipping accounts without enough space.',
}

export const routingPath = '/storage/routing-policy'

export function loadRoutingPolicy(path: string, signal: AbortSignal) {
  return apiFetch<{ policy: RoutingPolicy }>(path, { signal })
}
