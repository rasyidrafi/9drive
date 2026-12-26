import { MediaViewer } from '@/components/drive/MediaViewer'
import type { MediaFile } from './preview'

type MediaPreviewProps = {
  mediaIndex: number
  media: MediaFile[]
  hasMore: boolean
  loadMore: () => void
  starred: ReadonlySet<string> | null
  onStar: (id: string) => Promise<boolean>
  onSelect: (index: number) => void
  onClose: () => void
}

export function MediaPreview({
  mediaIndex,
  media,
  hasMore,
  loadMore,
  starred,
  onStar,
  onSelect,
  onClose,
}: MediaPreviewProps) {
  if (mediaIndex < 0) return null
  const current = media.at(mediaIndex)
  if (current === undefined) return null
  return (
    <MediaViewer
      index={mediaIndex}
      count={media.length}
      hasMore={hasMore}
      loadMore={loadMore}
      fileAt={(index: number) => {
        const file = media.at(index)
        if (file === undefined) throw new Error('Media preview index out of range')
        return file
      }}
      caption={current.date}
      select={onSelect}
      close={onClose}
      starred={starred?.has(current.id)}
      onStar={() => onStar(current.id)}
    />
  )
}
