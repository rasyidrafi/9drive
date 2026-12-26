import { MediaViewer } from '@/components/drive/MediaViewer'
import { apiFetch } from '@/lib/api'
import { galleryDateInfo, type GalleryFile } from '@/lib/gallery'
import { timelineFileAt, type TimelineData } from '@/lib/gallery-virtualization'
import type { UseGalleryFeedResult } from '@/lib/use-gallery-feed'

type GalleryTimelinePreviewProps = {
  preview?: GalleryFile | null
  previewIndex?: number
  data: TimelineData
  feed: UseGalleryFeedResult
  setPreviewId: (id: string) => void
  closePreview: () => void
}

export function GalleryTimelinePreview({
  preview,
  previewIndex,
  data,
  feed,
  setPreviewId,
  closePreview,
}: GalleryTimelinePreviewProps) {
  if (previewIndex === undefined || !preview) return null
  const currentFile = timelineFileAt(data, previewIndex)
  if (currentFile?.id !== preview.id) return null
  const previewDate = galleryDateInfo(currentFile)
  const { loadMore, hasMore } = feed
  const busy = feed.loading || feed.loadingMore
  const hasError = (feed.error ?? '') !== ''
  return (
    <MediaViewer
      index={previewIndex}
      count={data.items.length}
      fileAt={(index) => {
        const file = timelineFileAt(data, index)
        if (!file) throw new RangeError('Media viewer requested an invalid timeline index')
        return file
      }}
      caption={`${previewDate.source === 'captured' ? 'Taken' : 'Added'} ${previewDate.label}`}
      select={(index) => {
        const file = timelineFileAt(data, index)
        if (file) setPreviewId(file.id)
      }}
      close={closePreview}
      loadMore={loadMore}
      hasMore={hasMore}
      autoLoad={hasMore && !busy && !hasError}
      starred={!!currentFile.starred}
      onStar={async () => {
        const change = { fileIds: [currentFile.id], starred: !currentFile.starred }
        const { count } = await apiFetch<{ count: number }>('/library/stars', {
          method: 'PATCH',
          body: JSON.stringify(change),
        })
        if (count > 0) feed.reconcile(change)
        return count > 0
      }}
    />
  )
}
