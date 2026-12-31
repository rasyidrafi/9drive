import { useEffect, useState } from 'react'
import { apiFetch, formatBytes } from '@/lib/api'
import { createWorkspaceRefresh } from './workspace-refresh'

export type WorkspaceAccount = { id: string; email: string; provider: string; displayName?: string | null }

type StorageSummary = {
  totalBytes: string
  usedBytes: string
  availableBytes: string
  accounts: (WorkspaceAccount & { status: string; totalBytes: string | null })[]
}

type StorageBreakdown = { photo: string; video: string; document: string }

function isGoogleConnected(event: MessageEvent<unknown>) {
  const { data } = event
  return event.origin === window.location.origin && typeof data === 'object' && data !== null &&
    'type' in data && data.type === 'GOOGLE_CONNECTED' && 'status' in data && data.status === 'success'
}

export function useDriveWorkspace() {
  const [storage, setStorage] = useState<StorageSummary | null>(null)
  useEffect(() => {
    const summary = createWorkspaceRefresh(async signal => {
      const result = await apiFetch<StorageSummary>('/storage/summary', { signal })
      if (!signal.aborted) setStorage(result)
    })
    function handleGoogleConnected(event: MessageEvent<unknown>) {
      if (isGoogleConnected(event)) summary.request()
    }

    summary.request()
    window.addEventListener('9drive:storage-changed', summary.request)
    window.addEventListener('message', handleGoogleConnected)
    return () => {
      window.removeEventListener('9drive:storage-changed', summary.request)
      window.removeEventListener('message', handleGoogleConnected)
      summary.dispose()
    }
  }, [])
  return { storage }
}

function useWorkspaceBreakdown(open: boolean) {
  const [breakdown, setBreakdown] = useState<StorageBreakdown | null>(null)
  useEffect(() => {
    if (!open) return
    const request = createWorkspaceRefresh(async signal => {
      const result = await apiFetch<StorageBreakdown>('/storage/breakdown', { signal })
      if (!signal.aborted) setBreakdown(result)
    })
    request.request()
    window.addEventListener('9drive:storage-changed', request.request)
    return () => {
      window.removeEventListener('9drive:storage-changed', request.request)
      request.dispose()
    }
  }, [open])
  return breakdown
}

export function WorkspaceInfo({ storage }: { storage: StorageSummary }) {
  const [open, setOpen] = useState(false)
  const breakdown = useWorkspaceBreakdown(open)
  const knownCapacity = storage.accounts.length > 0 && storage.accounts.every(account => account.totalBytes !== null)
  const activeGoogle = storage.accounts.filter(account => account.provider === 'google_drive' && account.status === 'connected')
  return (
    <details className="folio-workspace" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{formatBytes(storage.usedBytes)} used{knownCapacity && ` of ${formatBytes(storage.totalBytes)}`}</summary>
      {knownCapacity && <progress aria-label="Storage used" value={Number(storage.usedBytes)} max={Number(storage.totalBytes) || 1} />}
      <dl>
        <dt>Photos</dt><dd>{breakdown ? formatBytes(breakdown.photo) : '—'}</dd>
        <dt>Videos</dt><dd>{breakdown ? formatBytes(breakdown.video) : '—'}</dd>
        <dt>Documents</dt><dd>{breakdown ? formatBytes(breakdown.document) : '—'}</dd>
        <dt>Free storage</dt><dd>{knownCapacity ? formatBytes(storage.availableBytes) : 'Not reported'}</dd>
      </dl>
      <strong>Google Drive · {activeGoogle.length} connected</strong>
      {activeGoogle.map(account => <p key={account.id}>{account.email}</p>)}
      <p className="mt-2">Virtual folders live in 9Drive. New uploads require supported S3 storage. Sync to fetch changes made directly on Google Drive.</p>
    </details>
  )
}
