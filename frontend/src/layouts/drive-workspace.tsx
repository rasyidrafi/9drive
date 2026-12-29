import { useEffect, useState } from 'react'
import { apiFetch, formatBytes } from '@/lib/api'
import { createLatestDriveRequest } from '@/lib/drive-listing'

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
  const [breakdown, setBreakdown] = useState<StorageBreakdown>({ photo: '0', video: '0', document: '0' })
  useEffect(() => {
    const summaryRequest = createLatestDriveRequest()
    const breakdownRequest = createLatestDriveRequest()

    function loadStorageStats() {
      void summaryRequest.run({ load: signal => apiFetch<StorageSummary>('/storage/summary', { signal }), onSuccess: setStorage })
      void breakdownRequest.run({ load: signal => apiFetch<StorageBreakdown>('/storage/breakdown', { signal }), onSuccess: setBreakdown })
    }
    function handleGoogleConnected(event: MessageEvent<unknown>) {
      if (isGoogleConnected(event)) loadStorageStats()
    }

    loadStorageStats()
    window.addEventListener('9drive:storage-changed', loadStorageStats)
    window.addEventListener('message', handleGoogleConnected)
    return () => {
      window.removeEventListener('9drive:storage-changed', loadStorageStats)
      window.removeEventListener('message', handleGoogleConnected)
      summaryRequest.cancel()
      breakdownRequest.cancel()
    }
  }, [])
  return { storage, breakdown }
}

export function WorkspaceInfo({ storage, breakdown }: { storage: StorageSummary; breakdown: StorageBreakdown }) {
  const knownCapacity = storage.accounts.length > 0 && storage.accounts.every(account => account.totalBytes !== null)
  const activeGoogle = storage.accounts.filter(account => account.provider === 'google_drive' && account.status === 'connected')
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
      {activeGoogle.map(account => <p key={account.id}>{account.email}</p>)}
      <p className="mt-2">Virtual folders live in 9Drive. New uploads require supported S3 storage. Sync to fetch changes made directly on Google Drive.</p>
    </details>
  )
}
