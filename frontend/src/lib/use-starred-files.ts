import { useEffect, useSyncExternalStore } from 'react'
import { useLocation } from 'react-router'
import { apiFetch } from '@/lib/api'
import { getStoredUser } from '@/lib/auth'
import { createStarStore, emptyStarState, legacyStarKey } from '@/lib/starred-files'

function currentUserId() {
  try {
    const id = getStoredUser()?.id
    return id === '' ? undefined : id
  } catch {
    return undefined
  }
}

function subscribeToAccount(onChange: () => void) {
  window.addEventListener('storage', onChange)
  return () => window.removeEventListener('storage', onChange)
}

const unavailableStore = {
  subscribe: () => () => undefined,
  getSnapshot: () => emptyStarState,
  reload: () => Promise.resolve(),
  revalidate: () => Promise.resolve(),
  toggleStar: () => Promise.resolve(false),
}

let current: { userId: string; store: ReturnType<typeof createStarStore> } | undefined

function withBrowserMigrationLock({ locks }: { locks?: LockManager }, { key, task }: { key: string; task: () => Promise<void> }) {
  return locks ? locks.request(`${key}:migration`, task) : task()
}

function getStore(userId: string | undefined) {
  if (userId === undefined) {
    current = undefined
    return unavailableStore
  }
  if (current?.userId === userId) return current.store

  const store = createStarStore(userId, {
    currentUserId,
    async read() {
      const data = await apiFetch<{ fileIds: string[] }>('/library/stars', { cache: 'no-store' })
      return data.fileIds
    },
    async write(fileIds, starred) {
      const data = await apiFetch<{ count: number }>('/library/stars', {
        method: 'PATCH',
        body: JSON.stringify({ fileIds, starred }),
      })
      return data.count
    },
    storage: {
      getItem: (key) => localStorage.getItem(key),
      setItem: (key, value) => localStorage.setItem(key, value),
      removeItem: (key) => localStorage.removeItem(key),
    },
    lock: (key, task) => withBrowserMigrationLock(navigator, { key, task }),
  })
  current = { userId, store }
  return store
}

function retryAfterStorageChange() {
  const userId = currentUserId()
  try {
    if (userId !== undefined && localStorage.getItem(legacyStarKey(userId)) !== null) void getStore(userId).revalidate()
  } catch {
    return
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('9drive:storage-changed', retryAfterStorageChange)
  import.meta.hot?.dispose(() => window.removeEventListener('9drive:storage-changed', retryAfterStorageChange))
}

export function useStarredFiles() {
  const { key: navigationKey } = useLocation()
  const userId = useSyncExternalStore(subscribeToAccount, currentUserId)
  const store = getStore(userId)
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  useEffect(() => {
    void store.reload()
  }, [store, navigationKey])
  return { ...state, reload: store.reload, toggleStar: store.toggleStar }
}
