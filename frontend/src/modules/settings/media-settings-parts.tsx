import { SettingsFormActions } from './detail'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { ProcessingSummarySkeleton } from './processing-storage-summary'
import { Button } from '@/components/ui/button'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { formatMediaDate, type MediaOverview } from './media'

const WORKER_SKELETON_LINES = 4

export function TimeText({ value, fallback }: { value: string | null | undefined; fallback: string }) {
  if (value === null || value === undefined || value === '' || !Number.isFinite(Date.parse(value))) return <>{fallback}</>
  return <time dateTime={value}>{formatMediaDate(value)}</time>
}

export function OverviewError({ error, data, loading, onRetry }: {
  error: string
  data: MediaOverview | null
  loading: boolean
  onRetry: () => void
}) {
  if (error === '') return null
  return <div className="storage-row">
    <StorageNotice feedback={{ text: data ? `${error} Showing the last known values — changes are paused until a refresh succeeds.` : error, error: true }} />
    <Button type="button" variant="outline" size="sm" loading={loading} onClick={onRetry}>Retry</Button>
  </div>
}

export function WorkersLoading() {
  return <LoadingRegion label="Loading media workers…" className="storage-stack">
    <div className="settings-media-facts">
      {[...new Array(WORKER_SKELETON_LINES).keys()].map((index) => <Lines key={index} />)}
    </div>
    <div className="storage-stack">
      <Bone w={172} h={21} />
      <Lines width="78%" />
      <Bone w={132} h={36} />
    </div>
  </LoadingRegion>
}

export function ProcessingLoading() {
  return <LoadingRegion label="Loading media processing…" className="thumbnail-settings">
    <SettingsSectionHeader title="Automatic thumbnail generation" />
    <div className="thumbnail-generation">
      <div className="thumbnail-rows">{['image', 'video'].map(kind => <div className="policy-row policy-row-flat" key={kind}>
        <Bone w={18} h={18} /><Lines width="68%" /><Bone w={38} h={22} />
      </div>)}</div>
      <div className="policy-row policy-row-flat"><Bone w={18} h={18} /><Lines width="82%" /><Bone w={46} h={14} /></div>
      <SettingsFormActions><Bone w={126} h={40} /><Bone w={190} h={40} /></SettingsFormActions>
    </div>
    <div className="thumbnail-backfill storage-row">
      <div className="skeleton-text">
        <Bone w={110} h={18} />
        <Bone w="min(330px, 65vw)" h={14} />
      </div>
      <Bone w={135} h={32} />
    </div>
    <ProcessingSummarySkeleton heading="Storage" rows={['Images', 'Videos', 'Faces (People)']} />
  </LoadingRegion>
}
