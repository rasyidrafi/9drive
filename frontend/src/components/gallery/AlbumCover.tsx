import { Images } from 'lucide-react'
import { PrivateThumbnail } from '@/components/ui/private-thumbnail'
import { thumbnailPath } from '@/lib/thumbnail-policy'
import { thumbnailObjectPosition, useThumbnailPresentation } from '@/lib/thumbnail-presentation'
import type { GalleryAlbum } from './GalleryActions'

export function AlbumCover({ album }: { album: GalleryAlbum }) {
  const id = album.coverFileId ?? ''
  const presentation = useThumbnailPresentation({
    id,
    thumbnailVersion: album.coverThumbnailVersion,
    thumbnailPositionX: album.coverThumbnailPositionX,
    thumbnailPositionY: album.coverThumbnailPositionY,
  })
  const thumbnailVersion = presentation.thumbnailVersion ?? ''
  const fallback = <Images size={15} />
  return <span aria-hidden="true" className="album-cover">
    {id !== '' && thumbnailVersion !== '' && album.count > 0
      ? <PrivateThumbnail path={thumbnailPath({ id, thumbnailVersion })} alt="" objectPosition={thumbnailObjectPosition(presentation)} fallback={fallback} />
      : fallback}
  </span>
}
