import { getAccessToken, getRefreshToken, getStoredUser } from './auth'

export const thumbnailReuse = import.meta.env.VITE_THUMBNAIL_REUSE !== 'false'

export function thumbnailPath(file: { id: string; thumbnailVersion: string }) {
  return `/files/${encodeURIComponent(file.id)}/thumbnail?v=${encodeURIComponent(file.thumbnailVersion)}`
}

// This is only a conservative reuse gate, not authentication. The API checks
// the session on every network request, including conditional requests.
export function canReuseSession() {
  try {
    if (!session || session !== getRefreshToken()) return false
    const payload = getAccessToken()?.split('.')[1]
    if (!payload) return false
    const { sub, exp } = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')))
    return !!owner && sub === owner && typeof exp === 'number' && exp * 1000 > Date.now()
  } catch {
    return false
  }
}

let session: string | null = null
let owner: string | undefined
export function bindThumbnailSession() {
  session = getRefreshToken()
  const user = getStoredUser()
  owner = !user?.status || user.status === 'active' ? user?.id : undefined
}
