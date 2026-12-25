import { LayoutCounts } from '@/components/ui/skeleton'
import { isFileDrag } from '@/lib/file-drop'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, NavLink, Outlet, useLocation, useNavigate, useOutletContext } from 'react-router-dom'
import { Braces, Gauge, History, LogOut, Moon, Settings, Sun } from 'lucide-react'
import { BrandLogo } from '@/components/drive/BrandLogo'
import { apiFetch, formatBytes } from '@/lib/api'
import { clearAuthSession, getStoredUser, updateStoredUser, type AuthUser } from '@/lib/auth'
import { createLatestDriveRequest } from '@/lib/drive-listing'
import { getGravatarUrl } from '@/lib/gravatar'
import { useDriveListing } from '@/lib/use-drive-listing'
import { peopleRoute, usePeopleAccess, type PeopleAccess } from '@people-extension'
import { DriveSearch } from './DriveSearch'
import { useUploadActions } from '@/context/UploadContext'
import { UploadStatus } from './UploadStatus'
import './drive-layout.css'

const tabs = [
  ['My drive', '/all-files'], ['Gallery', '/gallery'], ['Shared', '/shared'],
  ['Starred', '/starred'], ['Trash', '/trash'],
]

const accountLinks = [
  { label: 'Settings', icon: Settings, href: '/settings' },
  { label: 'Quota tracker', icon: Gauge, href: '/quota' },
  { label: 'Activity log', icon: History, href: '/activity' },
  { label: 'API keys', icon: Braces, href: '/api' },
]

type ConnectedAccount = {
  id: string
  email: string
  provider: string
  displayName?: string | null
}

type StorageSummary = {
  totalBytes: string
  usedBytes: string
  availableBytes: string
  accounts: (ConnectedAccount & { status: string; totalBytes: string | null })[]
}

type StorageBreakdown = { photo: string; video: string; document: string }

const emptyAccounts: ConnectedAccount[] = []

async function fetchConnectedAccounts(path: string, signal: AbortSignal) {
  const data = await apiFetch<{ accounts: ConnectedAccount[] }>(path, { signal })
  return data.accounts
}

export type DriveLayoutContext = { accounts: ConnectedAccount[]; peopleAccess: PeopleAccess }

export function useDriveLayoutActions() {
  return useOutletContext<DriveLayoutContext>()
}

function WorkspaceInfo({ storage, breakdown }: { storage: StorageSummary; breakdown: StorageBreakdown }) {
  const knownCapacity = storage.accounts.length > 0 && storage.accounts.every(account => account.totalBytes !== null)
  const activeGoogle = storage.accounts.filter((account) => account.provider === 'google_drive' && account.status === 'connected')
  return (
    <details className="folio-workspace">
      <summary>{formatBytes(storage.usedBytes)} used{knownCapacity && ` of ${formatBytes(storage.totalBytes)}`}</summary>
      {knownCapacity && <progress aria-label="Storage used" value={Number(storage.usedBytes)} max={Number(storage.totalBytes) || 1} />}
      <dl>
        <dt>Photos</dt><dd>{formatBytes(breakdown.photo)}</dd>
        <dt>Videos</dt><dd>{formatBytes(breakdown.video)}</dd>
        <dt>Documents</dt><dd>{formatBytes(breakdown.document)}</dd>
        <dt>Free storage</dt><dd>{knownCapacity ? formatBytes(storage.availableBytes) : 'Not reported'}</dd>
      </dl>
      <strong>Google Drive · {activeGoogle.length} connected</strong>
      {activeGoogle.map((account) => <p key={account.id}>{account.email}</p>)}
      <p className="mt-2">Virtual folders live in 9Drive. Google Drive uploads go to the 9drive folder. Sync to fetch changes made directly on Drive.</p>
    </details>
  )
}

function Avatar({ user }: { user: AuthUser | null }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    let active = true
    getGravatarUrl(user?.email, 80).then((value) => { if (active) setUrl(value) }).catch(() => undefined)
    return () => { active = false }
  }, [user?.email])
  return url ? <img src={url} alt="" onError={() => setUrl('')} /> : (user?.name || user?.email || 'U').trim().charAt(0).toUpperCase()
}

export function DriveLayout() {
  const navigate = useNavigate()
  const location = useLocation()
  const [libraryRevision, setLibraryRevision] = useState(0)
  useEffect(() => {
    function refreshLibrary() {
      if (['/gallery', '/all-files', '/trash'].includes(location.pathname)) setLibraryRevision(value => value + 1)
      window.dispatchEvent(new Event('9drive:storage-changed'))
    }
    window.addEventListener('9drive:library-invalidated', refreshLibrary)
    return () => window.removeEventListener('9drive:library-invalidated', refreshLibrary)
  }, [location.pathname])
  const [storedUser] = useState(getStoredUser)
  const [verifiedUser, setVerifiedUser] = useState<AuthUser | null>()
  const user = verifiedUser ?? storedUser
  const layoutCounts = useMemo(() => new Map<string, number>(), [user?.id])
  const peopleAccess = usePeopleAccess(verifiedUser === undefined
    ? undefined
    : verifiedUser?.role === 'admin' ? verifiedUser.id : null)
  const [storage, setStorage] = useState<StorageSummary | null>(null)
  const [breakdown, setBreakdown] = useState<StorageBreakdown>({ photo: '0', video: '0', document: '0' })
  const [panel, setPanel] = useState<'account' | 'filters' | null>(null)
  const accountRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLFormElement>(null)
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'))
  const { data: accounts = emptyAccounts, reload: reloadAccounts } = useDriveListing('/connected-accounts', fetchConnectedAccounts, 'Failed to load accounts')
  const outletContext = useMemo(() => ({ accounts, peopleAccess }), [accounts, peopleAccess])
  const storageAccountKey = useMemo(() => storage?.accounts?.map(({ id, email, provider }) => JSON.stringify([id, email, provider]))
    .sort().join('\n'), [storage])
  const previousStorageAccountKey = useRef<string | undefined>(undefined)

  function toggleTheme() {
    document.documentElement.classList.toggle('dark', !dark)
    document.documentElement.classList.toggle('light', dark)
    localStorage.setItem('9drive:theme', dark ? 'light' : 'dark')
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#f9f7ee' : '#14221d')
    setDark(!dark)
  }

  useEffect(() => {
    if (storageAccountKey === undefined) return
    // The same storage event also fires for uploads, deletes and quota changes.
    if (previousStorageAccountKey.current !== undefined && previousStorageAccountKey.current !== storageAccountKey) {
      void reloadAccounts()
    }
    previousStorageAccountKey.current = storageAccountKey
  }, [storageAccountKey, reloadAccounts])

  const uploads = useUploadActions()
  const [loggingOut, setLoggingOut] = useState(false)
  async function logout() {
    if (loggingOut) return
    const pending = uploads.hasPendingUploads()
    if (pending && !window.confirm('Stop remaining uploads and log out? Files already uploaded will stay in your drive.')) return
    setLoggingOut(true)
    if (pending) {
      // Don't strand a user in an authenticated session if storage is offline.
      await uploads.cancelAllUploads().catch(() => undefined)
    }
    await apiFetch('/auth/logout', { method: 'POST' }).catch(() => undefined)
    clearAuthSession()
    navigate('/login')
  }

  useEffect(() => {
    const userRequest = createLatestDriveRequest()
    const summaryRequest = createLatestDriveRequest()
    const breakdownRequest = createLatestDriveRequest()

    function loadStorageStats() {
      void summaryRequest.run((signal) => apiFetch<StorageSummary>('/storage/summary', { signal }), setStorage)
      void breakdownRequest.run((signal) => apiFetch<StorageBreakdown>('/storage/breakdown', { signal }), setBreakdown)
    }

    function handleGoogleConnected(event: MessageEvent) {
      if (event.origin === window.location.origin && event.data?.type === 'GOOGLE_CONNECTED' && event.data.status === 'success') {
        loadStorageStats()
      }
    }

    void userRequest.run(
      (signal) => apiFetch<{ user: AuthUser }>('/auth/me', { signal }),
      (data) => {
        setVerifiedUser(data.user)
        updateStoredUser(data.user)
      },
      () => setVerifiedUser(null),
    )
    loadStorageStats()
    window.addEventListener('9drive:storage-changed', loadStorageStats)
    window.addEventListener('message', handleGoogleConnected)
    return () => {
      window.removeEventListener('9drive:storage-changed', loadStorageStats)
      window.removeEventListener('message', handleGoogleConnected)
      userRequest.cancel()
      summaryRequest.cancel()
      breakdownRequest.cancel()
    }
  }, [])

  // Unhandled file drops must not navigate away from the app. Native file
  // inputs and the upload dialog keep their own drop behavior.
  useEffect(() => {
    function preventNavigation(event: DragEvent) {
      if (!isFileDrag(event.dataTransfer) || event.defaultPrevented) return
      if (event.target instanceof HTMLInputElement && event.target.type === 'file') return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'
    }
    window.addEventListener('dragover', preventNavigation)
    window.addEventListener('drop', preventNavigation)
    return () => {
      window.removeEventListener('dragover', preventNavigation)
      window.removeEventListener('drop', preventNavigation)
    }
  }, [])

  useEffect(() => { setPanel(null) }, [location])

  useEffect(() => {
    function dismiss(event: Event) {
      const container = panel === 'account' ? accountRef : searchRef
      if (panel && event.target instanceof Node && !container.current?.contains(event.target)) setPanel(null)
    }
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented) return
      if (event.key === 'Escape' && panel) {
        const container = panel === 'account' ? accountRef : searchRef
        container.current?.querySelector<HTMLButtonElement>('button[aria-expanded]')?.focus()
        setPanel(null)
      }
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return
      if (event.target instanceof Element && (event.target.closest('input, textarea, select, dialog, [role="dialog"]') || (event.target instanceof HTMLElement && event.target.isContentEditable))) return
      event.preventDefault()
      setPanel(null)
      searchRef.current?.querySelector('input')?.focus()
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
      window.removeEventListener('keydown', onKey)
    }
  }, [panel])

  return (
    <>
      <header className="folio-masthead">
        <div className="folio-container folio-bar">
          <Link className="folio-brand" to="/all-files" aria-label="9Drive home"><BrandLogo />9Drive</Link>
          <nav aria-label="Drive" className="folio-tabs">
            {tabs.map(([label, href]) => <NavLink key={href} to={href}>{label}</NavLink>)}
            {peopleRoute && peopleAccess.state === 'available' && <NavLink to={peopleRoute.path}>People</NavLink>}
          </nav>
          <DriveSearch key={location.key} ref={searchRef} accounts={accounts} open={panel === 'filters'} onOpenChange={(open) => setPanel(open ? 'filters' : null)} />
          <div className="folio-account" ref={accountRef}>
            <button className="folio-avatar" aria-label="Account" aria-expanded={panel === 'account'} onClick={() => setPanel(panel === 'account' ? null : 'account')}>
              <Avatar key={user?.email} user={user} />
            </button>
            {panel === 'account' && (
              <div className="folio-popover folio-account-panel">
                <div className="folio-identity"><strong>{user?.name || 'Account'}</strong><p>{user?.email}</p></div>
                {accountLinks.map(({ href, label, icon: Icon }) => (
                  <NavLink key={href} to={href}><Icon />{href === '/settings' && user?.role === 'admin' ? 'Settings & administration' : label}</NavLink>
                ))}
                <button onClick={toggleTheme}>{dark ? <Sun /> : <Moon />}Switch to {dark ? 'light' : 'dark'} theme</button>
                {storage && <WorkspaceInfo storage={storage} breakdown={breakdown} />}
                <button disabled={loggingOut} onClick={logout}><LogOut />Log out</button>
              </div>
            )}
          </div>
        </div>
      </header>
      <main className="folio-container">
        <LayoutCounts.Provider value={layoutCounts}><Outlet key={libraryRevision} context={outletContext satisfies DriveLayoutContext} /></LayoutCounts.Provider>
      </main>
      <UploadStatus />
    </>
  )
}
