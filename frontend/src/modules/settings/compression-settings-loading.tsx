import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import type { CompressionTab } from './navigation'
import { CompressionPolicySkeleton } from './compression-policy-panel'
import { Button } from '@/components/ui/button'
import { Bone, Lines, LoadingRegion, Skeleton } from '@/components/ui/skeleton'
import { StorageNotice } from '@/modules/storage/storage-ui'

export function CompressionReadError({
  error,
  hasData,
  reload,
}: {
  error: string
  hasData: boolean
  reload: () => void
}) {
  if (!error) return null
  const text = hasData
    ? `${error} Showing the last known values — changes are paused until a refresh succeeds.`
    : error
  return (
    <div className="storage-row">
      <StorageNotice feedback={{ text, error: true }} />
      <Button type="button" variant="outline" size="sm" onClick={reload}>
        Retry
      </Button>
    </div>
  )
}

export function CompressionSettingsLoading({ tab }: { tab: CompressionTab }) {
  if (tab === 'settings') return <CompressionPolicySkeleton />
  const review = tab === 'review'
  return <div className="storage-stack compression-owner-history">
    <SettingsSectionHeader id="compression-jobs-title" title={review ? 'Ready for review' : 'Compression activity'}>
      {!review && <div className="settings-compression-history-filters" aria-hidden="true">
        <div className="storage-field settings-compression-filter"><Bone h={34} /></div>
        <div className="storage-field settings-compression-filter"><Bone h={34} /></div>
      </div>}
    </SettingsSectionHeader>
    {review ? <CompressionReviewLoading /> : <CompressionJobsLoading />}
  </div>
}

export function CompressionReviewLoading() {
  return <LoadingRegion label="Loading copies awaiting review…">
    <div className="settings-review-head"><span className="flex items-center gap-2"><Bone w={15} h={15} /><Bone w={56} h={14} /></span></div>
    {['first', 'second'].map(key => <div key={key} className="settings-review-row">
      <Bone w={15} h={15} />
      <div className="settings-review-file"><Bone w={44} h={44} /><Lines width="68%" /></div>
      <div className="settings-review-sizes"><Lines width="58px" /></div>
      <Bone w={70} h={32} />
    </div>)}
  </LoadingRegion>
}

export function CompressionJobsLoading() {
  return (
    <LoadingRegion label="Loading compression jobs…">
      {['first', 'second', 'third', 'fourth'].map(key => (
        <div key={key} className="compression-history-placeholder">
          <Bone w={42} h={32} /><Bone w="78%" h={14} /><Bone w="68%" h={12} />
          <Bone w={62} h={12} /><Bone w={12} h={12} />
        </div>
      ))}
    </LoadingRegion>
  )
}

export function CompressionPagination({
  cursor,
  disabled,
  loadingMore,
  moreError,
  loadMore,
}: {
  cursor: string | null
  disabled: boolean
  loadingMore: boolean
  moreError: string
  loadMore: () => void
}) {
  return (
    <>
      {moreError && <StorageNotice feedback={{ text: moreError, error: true }} />}
      {cursor !== null && cursor !== '' && (
        <div className="storage-actions settings-compression-pagination">
          <Button
            type="button"
            variant="outline"
            disabled={disabled || loadingMore}
            onClick={loadMore}
          >
            {loadingMore ? <Skeleton variant="inline" label="Loading more…" /> : 'Load more'}
          </Button>
        </div>
      )}
    </>
  )
}
