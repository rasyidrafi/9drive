import { Images } from 'lucide-react'
import { PrivateThumbnail } from '@/components/ui/private-thumbnail'
import { thumbnailPath } from '@/lib/thumbnail-policy'
import { thumbnailObjectPosition, useThumbnailPresentation } from '@/lib/thumbnail-presentation'
import type { GalleryAlbum } from './GalleryActions'

export function AlbumCover({ album }: { album: GalleryAlbum }) {
  const { coverFileId: id, coverThumbnailVersion: thumbnailVersion } = album
  const presentation = useThumbnailPresentation({
    id: id ?? '',
    thumbnailVersion,
    thumbnailPositionX: album.coverThumbnailPositionX,
    thumbnailPositionY: album.coverThumbnailPositionY,
  })
  const fallback = <Images size={15} />
  return <span aria-hidden="true" className="album-cover">
    {id && presentation.thumbnailVersion && album.count > 0
      ? <PrivateThumbnail path={thumbnailPath({ id, thumbnailVersion: presentation.thumbnailVersion })} alt="" objectPosition={thumbnailObjectPosition(presentation)} fallback={fallback} />
      : fallback}
  </span>
}
