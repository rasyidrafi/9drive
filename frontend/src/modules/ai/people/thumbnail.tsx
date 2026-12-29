import { acquirePeopleThumbnail } from '@/lib/thumbnail-cache'
import { PrivateThumbnail } from '@/components/ui/private-thumbnail'
import { cn } from '@/lib/utils'
import { faceThumbnailPath } from './api'

type ThumbnailProps = { id: string; alt: string; className?: string; frameIndex?: number }

export default function Thumbnail({ id, alt, className, frameIndex }: ThumbnailProps) {
  return (
    <span className={cn('relative block overflow-hidden bg-inset', className)} aria-hidden={alt === '' || undefined}>
      <PrivateThumbnail path={faceThumbnailPath({ id, frameIndex })} alt={alt} acquire={acquirePeopleThumbnail} fallback={
        <span role="img" aria-label={alt} className="flex size-full items-center justify-center text-dim">
          <span aria-hidden="true">Face unavailable</span>
        </span>
      } />
    </span>
  )
}
