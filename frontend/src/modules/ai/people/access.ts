import { apiFetch } from '@/lib/api'

export type PeopleAccess = { enabled: boolean; indexing: boolean }

export async function getPeopleAccess(signal: AbortSignal): Promise<PeopleAccess> {
  const data = await apiFetch<unknown>('/system/ai/people/access', { signal, cache: 'no-store' })
  if (typeof data !== 'object' || data === null || !('enabled' in data) || !('indexing' in data) ||
    typeof data.enabled !== 'boolean' || typeof data.indexing !== 'boolean') throw new Error('Invalid People access')
  return { enabled: data.enabled, indexing: data.indexing }
}
