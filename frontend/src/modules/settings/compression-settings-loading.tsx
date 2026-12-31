import type { CompressionTab } from './navigation'
import { CompressionPolicySkeleton } from './compression-policy-panel'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { SettingsJobFiltersSkeleton, SettingsJobListSkeleton, SettingsJobSection } from './settings-job-list'

export function CompressionSettingsLoading({ tab }: { tab: CompressionTab }) {
  if (tab === 'settings') return <CompressionPolicySkeleton />
  const review = tab === 'review'
  return <SettingsJobSection id="compression-jobs-title" title={review ? 'Ready for review' : 'Compression activity'}
    filters={review ? undefined : <SettingsJobFiltersSkeleton count={2} />}>
    <SettingsJobListSkeleton layout={review ? 'review' : 'history'}
      label={review ? 'Loading copies awaiting review…' : 'Loading compression jobs…'} />
  </SettingsJobSection>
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
