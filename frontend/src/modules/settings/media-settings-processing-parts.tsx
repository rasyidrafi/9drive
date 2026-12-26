import { Database } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { formatBytes } from '@/lib/api'
import type { MediaPolicy } from './media'

export function MediaBackfillSection({ policy, busy, disabled, onStart }: {
  policy: MediaPolicy; busy: boolean; disabled: boolean; onStart: () => void
}) {
  return <div className="settings-media-section storage-row" aria-labelledby="media-backfill-title">
    <div className="settings-media-heading">
      <h4 id="media-backfill-title" className="font-semibold">Existing library</h4>
      <p className="storage-meta">Generate missing previews for images and videos.</p>
    </div>
    <Button type="button" size="sm" disabled={policy.backfillActive || disabled} onClick={onStart}>
      {busy ? 'Starting…' : policy.backfillActive ? 'Generating…' : 'Generate missing'}
    </Button>
  </div>
}

export function MediaStorageCacheSection({ outputBytes }: { outputBytes: number }) {
  return <div aria-labelledby="media-storage-title">
    <h4 id="media-storage-title" className="font-semibold">Storage</h4>
    <div className="policy-row">
      <Database size={18} aria-hidden="true" />
      <span>Thumbnail cache<span className="storage-meta block">Stored on this server</span></span>
      <span>{formatBytes(outputBytes)}</span>
    </div>
  </div>
}
