import { useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router'
import { apiFetch } from '@/lib/api'
import { getStoredUser, updateStoredUser, type AuthUser } from '@/lib/auth'
import { createLatestDriveRequest } from '@/lib/drive-listing'
import { isFileDrag } from '@/lib/file-drop'
import { useDriveListing } from '@/lib/use-drive-listing'
import type { WorkspaceAccount } from './drive-workspace'

const emptyAccounts: WorkspaceAccount[] = []

export function useDriveUser() {
  const [storedUser] = useState(getStoredUser)
  const [verifiedUser, setVerifiedUser] = useState<AuthUser | null>()
  const user = verifiedUser ?? storedUser
  const userId = user?.id
  const [layout, setLayout] = useState(() => ({ userId, counts: new Map<string, number>() }))
  if (layout.userId !== userId) setLayout({ userId, counts: new Map<string, number>() })
  const adminId =
    verifiedUser === undefined ? undefined : verifiedUser?.role === 'admin' ? verifiedUser.id : null

  useEffect(() => {
    const request = createLatestDriveRequest()
    void request.run({
      load: (signal) => apiFetch<{ user: AuthUser }>('/auth/me', { signal }),
      onSuccess: ({ user: verified }) => {
        setVerifiedUser(verified)
        updateStoredUser(verified)
      },
      onError: () => setVerifiedUser(null),
    })
    return () => request.cancel()
  }, [])
  return { user, adminId, layoutCounts: layout.counts }
}

async function fetchConnectedAccounts(path: string, signal: AbortSignal) {
  const data = await apiFetch<{ accounts: WorkspaceAccount[] }>(path, { signal })
  return data.accounts
}

export function useDriveAccounts(storageAccounts: WorkspaceAccount[] | undefined) {
  const { data: accounts = emptyAccounts, reload } = useDriveListing({
    path: '/connected-accounts',
    load: fetchConnectedAccounts,
    fallbackError: 'Failed to load accounts',
  })
  const storageKey = storageAccounts
    ?.map(({ id, email, provider }) => JSON.stringify([id, email, provider]))
    .sort()
    .join('\n')
  const previousStorageKey = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (storageKey === undefined) return
    if (previousStorageKey.current !== undefined && previousStorageKey.current !== storageKey)
      void reload()
    previousStorageKey.current = storageKey
  }, [storageKey, reload])
  return accounts
}

function preventDropNavigation(event: DragEvent) {
  if (!isFileDrag(event.dataTransfer) || event.defaultPrevented) return
  if (event.target instanceof HTMLInputElement && event.target.type === 'file') return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'
}

export function useDriveWindowEvents() {
  const { pathname } = useLocation()
  const [libraryRevision, setLibraryRevision] = useState(0)
  useEffect(() => {
    function refreshLibrary() {
      if (['/gallery', '/all-files', '/recent', '/trash'].includes(pathname))
        setLibraryRevision((value) => value + 1)
      window.dispatchEvent(new Event('9drive:storage-changed'))
    }
    window.addEventListener('9drive:library-invalidated', refreshLibrary)
    return () => window.removeEventListener('9drive:library-invalidated', refreshLibrary)
  }, [pathname])
  useEffect(() => {
    window.addEventListener('dragover', preventDropNavigation)
    window.addEventListener('drop', preventDropNavigation)
    return () => {
      window.removeEventListener('dragover', preventDropNavigation)
      window.removeEventListener('drop', preventDropNavigation)
    }
  }, [])
  return libraryRevision
}
