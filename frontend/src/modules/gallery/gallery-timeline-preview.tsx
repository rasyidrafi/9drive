import { MediaViewer } from '@/components/drive/MediaViewer'
import { useState } from 'react'
import { useSearchParams } from 'react-router'
import { useDriveListing } from '@/lib/use-drive-listing'
import { apiFetch } from '@/lib/api'
import { galleryDateInfo, type GalleryFile } from '@/lib/gallery'
import { indexTimeline, timelineFileAt, type TimelineData } from '@/lib/gallery-virtualization'
import type { UseGalleryFeedResult } from '@/lib/use-gallery-feed'
import { FileQuestion } from 'lucide-react'
import { ResourceState } from '@/components/drive/ResourceUI'

type GalleryTimelinePreviewProps = {
  onLinkedStar?: (starred: boolean) => void
  preview?: GalleryFile | null
  previewIndex?: number
  data: TimelineData
  feed: UseGalleryFeedResult
  setPreviewId: (id: string) => void
  closePreview: () => void
}

function canAutoLoad(feed: UseGalleryFeedResult) {
  return !feed.loading && !feed.loadingMore && !Boolean(feed.error)
}

export function GalleryTimelinePreview({
  onLinkedStar,
  preview,
  previewIndex,
  data,
  feed,
  setPreviewId,
  closePreview,
}: GalleryTimelinePreviewProps) {
  if (previewIndex === undefined) return null
  const currentFile = timelineFileAt(data, previewIndex)
  if (!currentFile || currentFile.id !== preview?.id) return null
  const previewDate = galleryDateInfo(currentFile)
  const { loadMore } = feed
  const hasMore = !onLinkedStar && feed.hasMore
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
      autoLoad={hasMore && canAutoLoad(feed)}
      starred={!!currentFile.starred}
      onStar={async () => {
        const change = { fileIds: [currentFile.id], starred: !currentFile.starred }
        const { count } = await apiFetch<{ count: number }>('/library/stars', {
          method: 'PATCH',
          body: JSON.stringify(change),
        })
        if (count > 0) {
          feed.reconcile(change)
          onLinkedStar?.(change.starred)
        }
        return count > 0
      }}
    />
  )
}

function loadLinkedPhoto(path: string, signal: AbortSignal) {
  return apiFetch<{ file: GalleryFile }>(path, { signal, cache: 'no-store' }).then(({ file }) => file)
}

export function LinkedGalleryPhoto({ feed }: { feed: UseGalleryFeedResult }) {
  const [params, setParams] = useSearchParams()
  const [attempt, setAttempt] = useState(0)
  const id = params.get('photo') ?? ''
  function close() {
    const next = new URLSearchParams(params)
    next.delete('photo')
    setParams(next, { replace: true })
  }
  if (!id) return null
  return <LinkedPhoto key={`${id}:${attempt}`} id={id} feed={feed} close={close} retry={() => setAttempt(value => value + 1)} />
}

function LinkedPhoto({ id, feed, close, retry }: { id: string; feed: UseGalleryFeedResult; close: () => void; retry: () => void }) {
  const [star, setStar] = useState<{ id: string; starred: boolean }>()
  const { data: file, error } = useDriveListing({ path: `/files/${encodeURIComponent(id)}`,
    load: loadLinkedPhoto, fallbackError: 'Photo unavailable.' })
  if (error !== undefined || (file && !file.mimeType.startsWith('image/'))) {
    return <div><ResourceState icon={FileQuestion} title="Photo unavailable" description="This photo could not be opened." error onRetry={retry} /><button type="button" onClick={close}>Close</button></div>
  }
  if (!file) return <div><p role="status">Opening photo…</p><button type="button" onClick={close}>Close</button></div>
  const preview = star?.id === id ? { ...file, starred: star.starred } : file
  const data = indexTimeline([preview], { dates: galleryDateInfo, cache: new WeakMap() })
  return <GalleryTimelinePreview onLinkedStar={starred => setStar({ id, starred })} preview={preview} previewIndex={0} data={data} feed={feed} setPreviewId={close} closePreview={close} />
}
