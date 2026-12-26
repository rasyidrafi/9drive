import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { formatDate } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
import type { createVectorIndexSettings } from './vector-index-settings'

type Snapshot = ReturnType<ReturnType<typeof createVectorIndexSettings>['getSnapshot']>

export function VectorIndexStatus({ snapshot: { status, phase } }: { snapshot: Snapshot }) {
  if (!status) {
    return phase === 'loading' ? <LoadingRegion label="Checking index…" className="storage-stack">
      <Bone w={148} h={20} />
      {['image', 'face'].map(kind => <div className="storage-check" key={kind}><Bone w={16} h={16} /><Bone w="60%" h={12} /></div>)}
    </LoadingRegion> : null
  }

  return <details className="storage-meta">
    <summary>{phase !== 'ready' && 'Last known: '}{status.healthy ? 'Index online' : 'Index unavailable'} · {status.indexed.toLocaleString()} indexed{status.failed > 0 && ` · ${status.failed} failed`}</summary>
    <p>Qdrant · {status.pending.toLocaleString()} pending · {status.points.toLocaleString()} vectors</p>
    {status.lastSyncAt !== null && <p>Last sync: <time dateTime={status.lastSyncAt}>{formatDate(status.lastSyncAt)}</time></p>}
    <p>The index uses private copies of results. No new analysis runs.</p>
  </details>
}

function failureMessage({ notice, status }: Snapshot) {
  if (notice === 'unconfirmed') return 'Could not confirm the change. Refresh to check what was saved before enabling indexing.'
  const reason = status ? 'Could not refresh. Showing the last known settings.' : 'Could not load index status.'
  return `${reason} Refresh successfully before enabling indexing.`
}

export function VectorIndexFeedback({ snapshot }: { snapshot: Snapshot }) {
  const { notice, phase } = snapshot
  return <>
    {notice === 'saved' && <StorageNotice feedback={{ text: 'Indexing choices saved.' }} />}
    {notice === 'withdrawn' && <StorageNotice feedback={{ text: 'Withdrawal saved. Index cleanup happens in the background.' }} />}
    {phase === 'failed' && <StorageNotice feedback={{ error: true, text: failureMessage(snapshot) }} />}
  </>
}
