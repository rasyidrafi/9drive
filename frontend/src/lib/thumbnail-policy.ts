import type { FilePresentation } from '@/data/drive-data'
import { getAccessToken, getSessionId, getStoredUser } from './auth'

export const thumbnailReuse = import.meta.env.VITE_THUMBNAIL_REUSE !== 'false'

export function presentationVersion(version: string, recovery?: FilePresentation) {
  if (!recovery || recovery.outcome === 'NORMAL') return version
  if (!/^[a-f0-9]{64}$/.test(recovery.version)) return ''
  return `${version}.${recovery.version}`
}

export function thumbnailPath(file: { id: string; thumbnailVersion: string; presentation?: FilePresentation }) {
  const version = presentationVersion(file.thumbnailVersion, file.presentation)
  if (!version) return ''
  return `/files/${encodeURIComponent(file.id)}/thumbnail?v=${encodeURIComponent(version)}`
}

const MS_PER_SECOND = 1000

function hasFreshOwnerClaim(payload: string, expectedOwner: string) {
  const claims: unknown = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')))
  if (claims === null || typeof claims !== 'object') return false
  const { sub, exp, sid } = claims as Record<string, unknown>
  return sub === expectedOwner && (sid === undefined || sid === session) && typeof exp === 'number' && exp * MS_PER_SECOND > Date.now()
}

export function canReuseSession() {
  try {
    if (session === null || session === '' || session !== getSessionId()) return false
    if (owner === undefined || owner === '') return false
    const payload = getAccessToken()?.split('.')[1]
    return payload !== undefined && payload !== '' && hasFreshOwnerClaim(payload, owner)
  } catch {
    return false
  }
}

let session: string | null = null
let owner: string | undefined
export function bindThumbnailSession() {
  session = getSessionId()
  const user = getStoredUser()
  const status = user?.status
  owner = status == null || status === '' || status === 'active' ? user?.id : undefined
}
