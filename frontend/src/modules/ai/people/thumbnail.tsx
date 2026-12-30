import { useEffect, useState } from 'react'
import { acquirePeopleThumbnail } from '@/lib/thumbnail-cache'
import { PrivateThumbnail } from '@/components/ui/private-thumbnail'
import { cn } from '@/lib/utils'
import { faceThumbnailPath } from './api'
import { peopleInvalidatedEvent } from '@/lib/thumbnail-session'

type ThumbnailProps = { id: string; alt: string; className?: string; frameIndex?: number; ignored?: boolean }

export default function Thumbnail({ id, alt, className, frameIndex, ignored }: ThumbnailProps) {
  const [localRevision, setLocalRevision] = useState(0)
  useEffect(() => {
    const update = (event: Event) => {
      const ids: unknown = (event as CustomEvent<{ ids?: unknown } | undefined>).detail?.ids
      if (Array.isArray(ids) && ids.includes(id)) setLocalRevision(value => value + 1)
    }
    window.addEventListener(peopleInvalidatedEvent, update)
    return () => window.removeEventListener(peopleInvalidatedEvent, update)
  }, [id])
  return (
    <span className={cn('relative block overflow-hidden bg-inset', className)} aria-hidden={alt === '' || undefined}>
      <PrivateThumbnail key={localRevision} path={faceThumbnailPath({ id, frameIndex, ignored })} alt={alt} acquire={acquirePeopleThumbnail} fallback={
        <span role="img" aria-label={alt} className="flex size-full items-center justify-center text-dim">
          <span aria-hidden="true">Face unavailable</span>
        </span>
      } />
    </span>
  )
}
