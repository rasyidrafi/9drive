import { API_URL, apiFetch } from './api'

export type RecoveryState = {
  state: 'checking' | 'unavailable'
  stage?: 'identifying' | 'reading' | 'recovering' | 'verifying'
  bytes?: string
  totalBytes?: string
}

export type PreviewAccess = {
  url: string
  posterPreviewUrl?: string
  animationDelaysMs?: number[]
  driveUrl?: string
  directUrl?: string
  version: string
  recoveryState?: RecoveryState
  recovery?: {
    mimeType: string
    outcome: 'NORMAL' | 'REPAIRED' | 'PARTIAL'
    version: string
    coverage?: { frames: number; totalFrames: null; missingTail: true }
  }
}

export async function requestPreviewAccess(
  fileId: string,
  { signal, preferRecovery = false }: { signal: AbortSignal; preferRecovery?: boolean },
): Promise<PreviewAccess> {
  const data = await apiFetch<
    Omit<PreviewAccess, 'url' | 'recovery'> & {
      path: string
      recovery?: NonNullable<PreviewAccess['recovery']> & { path: string }
    }
  >(`/files/${encodeURIComponent(fileId)}/preview-token${preferRecovery ? '?recovery=1' : ''}`, {
    method: 'POST',
    signal,
  })
  const { path, recovery, ...access } = data
  if (preferRecovery && recovery) {
    const { path: recoveryPath, ...presentation } = recovery
    return {
      ...access,
      driveUrl: undefined,
      directUrl: undefined,
      recovery: presentation,
      ...(presentation.outcome === 'NORMAL' && presentation.mimeType.startsWith('video/') && { posterPreviewUrl: `${API_URL}${path}` }),
      url: `${API_URL}${recoveryPath}`,
    }
  }
  return { ...access, url: `${API_URL}${path}` }
}
