import { Button } from '@/components/ui/button'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { formatMediaDate, type MediaOverview } from './media'

const WORKER_SKELETON_LINES = 4
const PROCESSING_SKELETON_LINES = 2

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
    <Button type="button" variant="outline" size="sm" disabled={loading} onClick={onRetry}>{loading ? 'Retrying…' : 'Retry'}</Button>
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
  return <LoadingRegion label="Loading media processing…" className="storage-stack">
    <Bone w={190} h={21} />
    <div className="storage-stack">
      <Lines width="68%" />
      <Lines width="54%" />
    </div>
    <div className="settings-media-facts">
      {[...new Array(PROCESSING_SKELETON_LINES).keys()].map((index) => <Lines key={index} />)}
    </div>
    <Bone w={154} h={36} />
  </LoadingRegion>
}
