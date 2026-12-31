import { API_URL, apiFetch } from './api'

export type PreviewAccess = {
  url: string
  animationDelaysMs?: number[]
  driveUrl?: string
  directUrl?: string
  directExpiresAt?: number
  version: string
}

export type PreviewDirectMode = 'always' | 'auto' | 'never'

export async function requestPreviewAccess(
  fileId: string,
  { signal, direct = 'always' }: { signal: AbortSignal; direct?: PreviewDirectMode },
): Promise<PreviewAccess> {
  const query = direct === 'auto' ? '?direct=auto' : direct === 'never' ? '?direct=0' : ''
  const { path, ...access } = await apiFetch<Omit<PreviewAccess, 'url'> & { path: string }>(`/files/${encodeURIComponent(fileId)}/preview-token${query}`, {
    method: 'POST',
    signal,
  })
  return { ...access, url: `${API_URL}${path}` }
}
