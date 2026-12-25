export type AuthUser = {
  id: string
  name: string
  email: string
  status?: string
  role?: 'admin' | 'user'
}

const ACCESS_TOKEN_KEY = '9drive.accessToken'
const REFRESH_TOKEN_KEY = '9drive.refreshToken'
const USER_KEY = '9drive.user'

const sessionEvents = new EventTarget()

export function onSessionChange(reset: () => void) {
  sessionEvents.addEventListener('change', reset)
  return () => sessionEvents.removeEventListener('change', reset)
}

export function isSessionStorageChange(key: string | null) {
  return key === null || key === REFRESH_TOKEN_KEY
}

export function getAccessToken() {
  return localStorage.getItem(ACCESS_TOKEN_KEY)
}

export function getRefreshToken() {
  return localStorage.getItem(REFRESH_TOKEN_KEY)
}

export function getStoredUser(): AuthUser | null {
  const raw = localStorage.getItem(USER_KEY)
  return raw ? JSON.parse(raw) as AuthUser : null
}

export function setAuthSession(accessToken: string, refreshToken: string, user: AuthUser) {
  localStorage.setItem(ACCESS_TOKEN_KEY, accessToken)
  localStorage.setItem(REFRESH_TOKEN_KEY, refreshToken)
  localStorage.setItem(USER_KEY, JSON.stringify(user))
  sessionEvents.dispatchEvent(new Event('change'))
}

export function updateStoredUser(user: AuthUser) {
  const previous = getStoredUser()
  localStorage.setItem(USER_KEY, JSON.stringify(user))
  if (previous?.id !== user.id || previous.role !== user.role || (previous.status ?? 'active') !== (user.status ?? 'active')) {
    sessionEvents.dispatchEvent(new Event('change'))
  }
}

export function setAccessToken(accessToken: string) {
  localStorage.setItem(ACCESS_TOKEN_KEY, accessToken)
}

export function clearAuthSession() {
  localStorage.removeItem(ACCESS_TOKEN_KEY)
  localStorage.removeItem(REFRESH_TOKEN_KEY)
  localStorage.removeItem(USER_KEY)
  sessionEvents.dispatchEvent(new Event('change'))
}
