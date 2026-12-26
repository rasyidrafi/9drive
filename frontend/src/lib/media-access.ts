import { API_URL, apiFetch } from './api'

export type PreviewAccess = {
  url: string
  animationDelaysMs?: number[]
  driveUrl?: string
  directUrl?: string
  version: string
}

export async function requestPreviewAccess(fileId: string, signal: AbortSignal): Promise<PreviewAccess> {
  const data = await apiFetch<Omit<PreviewAccess, 'url'> & { path: string }>(
    `/files/${encodeURIComponent(fileId)}/preview-token`, { method: 'POST', signal },
  )
  const { path, ...access } = data
  return { ...access, url: `${API_URL}${path}` }
}
