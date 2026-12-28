import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import { Button } from '@/components/ui/button'
import { formatBytes } from '@/lib/api'
import type { MediaOverview, MediaPolicy } from './media'
import { ProcessingStorageSummary } from './processing-storage-summary'

export function MediaBackfillSection({ policy, faceEnabled, busy, disabled, onStart }: {
  policy: MediaPolicy; faceEnabled: boolean; busy: boolean; disabled: boolean; onStart: () => void
}) {
  return <div className="thumbnail-backfill storage-row" aria-labelledby="media-backfill-title">
    <div className="settings-media-heading">
      <SettingsSectionTitle id="media-backfill-title">Existing library</SettingsSectionTitle>
      <p className="storage-meta">{faceEnabled ? 'Generate missing thumbnails for images, videos, and detected faces.' : 'Generate missing thumbnails for images and videos.'}</p>
    </div>
    <Button type="button" size="sm" disabled={disabled} loading={busy || policy.backfillActive} onClick={onStart}>
      Generate missing
    </Button>
  </div>
}

export function MediaStorageCacheSection({ data }: { data: MediaOverview }) {
  const bytes = data.thumbnailBytes
  return <ProcessingStorageSummary heading="Storage" label="Thumbnail cache" description="Total stored on this server"
    total={formatBytes(bytes?.total ?? data.outputBytes)} rows={[
      ['Images', bytes ? formatBytes(bytes.images) : '—'],
      ['Videos', bytes ? formatBytes(bytes.videos) : '—'],
      ['Faces (People)', bytes ? formatBytes(bytes.faces) : '—'],
    ]} />
}
