import { Images } from 'lucide-react'
import { PrivateThumbnail } from '@/components/ui/private-thumbnail'
import { thumbnailPath } from '@/lib/thumbnail-policy'
import type { GalleryAlbum } from './GalleryActions'

export function AlbumCover({ album }: { album: GalleryAlbum }) {
  const { coverFileId: id, coverThumbnailVersion: thumbnailVersion } = album
  const fallback = <Images size={15} />
  return <span aria-hidden="true" className="album-cover">
    {id && thumbnailVersion && album.count > 0
      ? <PrivateThumbnail path={thumbnailPath({ id, thumbnailVersion })} alt="" fallback={fallback} />
      : fallback}
  </span>
}
