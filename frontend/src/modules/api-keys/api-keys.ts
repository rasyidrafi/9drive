import { apiFetch } from '@/lib/api'

export type ApiKey = {
  id: string
  name: string
  keyPrefix: string
  scopes: string[]
  status: string
  lastUsedAt: string | null
  expiresAt: string | null
  revokedAt: string | null
  createdAt: string
}

export async function loadApiKeys(signal: AbortSignal) {
  const { apiKeys } = await apiFetch<{ apiKeys: ApiKey[] }>('/api-keys', {
    signal,
    cache: 'no-store',
  })
  return apiKeys
}

export function createApiKey(name: string, signal: AbortSignal) {
  return apiFetch<{ apiKey: ApiKey; secret: string }>('/api-keys', {
    method: 'POST',
    body: JSON.stringify({ name }),
    cache: 'no-store',
    signal,
  })
}

export function revokeApiKey(id: string, signal: AbortSignal) {
  return apiFetch(`/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE', signal })
}
