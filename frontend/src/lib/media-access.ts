import { API_URL, apiFetch } from './api'

export type PreviewAccess = {
  url: string
  driveUrl?: string
  directUrl?: string
  version: string
}

export async function requestPreviewAccess(fileId: string, signal: AbortSignal): Promise<PreviewAccess> {
  const data = await apiFetch<{ path: string; driveUrl?: string; directUrl?: string; version: string }>(
    `/files/${encodeURIComponent(fileId)}/preview-token`, { method: 'POST', signal },
  )
  return { url: `${API_URL}${data.path}`, driveUrl: data.driveUrl, directUrl: data.directUrl, version: data.version }
}
