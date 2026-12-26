export type AuthUser = {
  id: string
  name: string
  email: string
  status?: string
  role?: 'admin' | 'user'
}

const SESSION_KEY = '9drive.sessionId'
const USER_KEY = '9drive.user'

// DESIGN: The ID scopes client state across tabs. Only the HttpOnly cookie can renew it.
let access: { sessionId: string; token: string } | undefined
const sessionEvents = new EventTarget()

export function removeLegacyCredentials() {
  localStorage.removeItem('9drive.accessToken')
  localStorage.removeItem('9drive.refreshToken')
  if (getSessionId() === null) localStorage.removeItem(USER_KEY)
}

export function onSessionChange(reset: () => void) {
  sessionEvents.addEventListener('change', reset)
  return () => sessionEvents.removeEventListener('change', reset)
}

export function isSessionStorageChange(key: string | null) {
  return key === null || key === SESSION_KEY
}

export function getAccessToken() {
  return access !== undefined && access.sessionId === getSessionId() ? access.token : null
}

export function getSessionId() {
  return localStorage.getItem(SESSION_KEY)
}

export function getStoredUser(): AuthUser | null {
  const raw = localStorage.getItem(USER_KEY)
  return raw === null || raw === '' ? null : (JSON.parse(raw) as AuthUser)
}

export type AuthSession = { accessToken: string; sessionId: string; user: AuthUser }

export function setAuthSession({ accessToken, sessionId, user }: AuthSession) {
  if (typeof sessionId !== 'string' || sessionId === '' || typeof accessToken !== 'string' || accessToken === '') {
    throw new TypeError('Invalid browser session')
  }
  localStorage.setItem(USER_KEY, JSON.stringify(user))
  localStorage.setItem(SESSION_KEY, sessionId)
  access = { sessionId, token: accessToken }
  sessionEvents.dispatchEvent(new Event('change'))
}

export function updateStoredUser(user: AuthUser) {
  const previous = getStoredUser()
  localStorage.setItem(USER_KEY, JSON.stringify(user))
  if (
    previous?.id !== user.id ||
    previous.role !== user.role ||
    (previous.status ?? 'active') !== (user.status ?? 'active')
  ) {
    sessionEvents.dispatchEvent(new Event('change'))
  }
}

export function setAccessToken(accessToken: string, sessionId = getSessionId()) {
  if (sessionId === null || sessionId === '' || sessionId !== getSessionId()) return
  const restoring = getAccessToken() === null
  access = { sessionId, token: accessToken }
  if (restoring) sessionEvents.dispatchEvent(new Event('change'))
}

export function clearAuthSession() {
  access = undefined
  localStorage.removeItem(SESSION_KEY)
  localStorage.removeItem(USER_KEY)
  sessionEvents.dispatchEvent(new Event('change'))
}
