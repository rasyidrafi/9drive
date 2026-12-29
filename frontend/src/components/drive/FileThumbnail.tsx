import { Film, Star } from 'lucide-react'
import type { ComponentProps } from 'react'
import { FileCover } from './FileCover'
import './file-thumbnail.css'

type FileThumbnailProps = {
  file: ComponentProps<typeof FileCover>['file']
  size?: string
  metadata?: string
  starred?: boolean
  suppressThumbnail?: boolean
}

export function FileThumbnail({ file, size, metadata, starred = false, suppressThumbnail = false }: FileThumbnailProps) {
  const video = file.mimeType?.startsWith('video/') === true
  return (
    <span className="file-thumbnail" data-video={video || undefined} data-starred={starred || undefined}>
      <FileCover file={file} showVideoIcon={false} suppressThumbnail={suppressThumbnail} />
      {video && <span className="file-thumbnail-icon file-thumbnail-video" aria-hidden="true"><Film size={15} /></span>}
      {size !== undefined && <span className="file-thumbnail-size folio-bytes">{size}</span>}
      {metadata !== undefined && <span className="file-thumbnail-metadata">{metadata}</span>}
      {starred && <span className="file-thumbnail-icon file-thumbnail-star" role="img" aria-label="Starred"><Star size={14} fill="currentColor" /></span>}
    </span>
  )
}
