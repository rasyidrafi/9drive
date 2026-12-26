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

export function CompressionSettingsLoading() {
  return (
    <LoadingRegion label="Loading compression settings…" className="storage-stack">
      <div className="settings-compression-facts">
        {Array.from({ length: 3 }, (_item, index) => (
          <Lines key={index} />
        ))}
      </div>
      <div className="storage-stack">
        <Bone w={172} h={21} />
        <Lines width="78%" />
        <Bone w={132} h={36} />
      </div>
    </LoadingRegion>
  )
}

export function CompressionJobsLoading() {
  return (
    <LoadingRegion label="Loading compression jobs…" className="storage-stack">
      <Lines width="72%" />
      <Lines width="58%" />
      <Lines width="64%" />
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
