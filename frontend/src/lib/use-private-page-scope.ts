import { useSyncExternalStore } from 'react'
import { getSessionId, getStoredUser, isSessionStorageChange, onSessionChange } from '@/lib/auth'

let lastOwner: string | undefined
let lastSession: string | null = null
let scope = 0

function getScope() {
  const owner = getStoredUser()?.id
  const session = getSessionId()
  if (owner !== lastOwner || session !== lastSession) {
    lastOwner = owner
    lastSession = session
    scope += 1
  }
  return scope
}

function subscribe(notify: () => void) {
  function onStorage(event: StorageEvent) {
    if (event.storageArea === localStorage && isSessionStorageChange(event.key)) notify()
  }
  const unsubscribe = onSessionChange(notify)
  window.addEventListener('storage', onStorage)
  return () => {
    unsubscribe()
    window.removeEventListener('storage', onStorage)
  }
}

export function usePrivatePageScope() {
  return useSyncExternalStore(subscribe, getScope, () => 0)
}
