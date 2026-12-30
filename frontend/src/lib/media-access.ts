import { API_URL, apiFetch } from './api'

export type PreviewAccess = {
  url: string
  animationDelaysMs?: number[]
  driveUrl?: string
  directUrl?: string
  version: string
}

export async function requestPreviewAccess(
  fileId: string,
  { signal }: { signal: AbortSignal },
): Promise<PreviewAccess> {
  const { path, ...access } = await apiFetch<Omit<PreviewAccess, 'url'> & { path: string }>(`/files/${encodeURIComponent(fileId)}/preview-token`, {
    method: 'POST',
    signal,
  })
  return { ...access, url: `${API_URL}${path}` }
}
