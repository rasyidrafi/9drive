import { useSyncExternalStore } from 'react'
import { acquirePeopleThumbnail, clearPeopleThumbnails } from '@/lib/thumbnail-cache'
import { PrivateThumbnail } from '@/components/ui/private-thumbnail'
import { cn } from '@/lib/utils'
import { faceThumbnailPath } from './api'

type ThumbnailProps = { id: string; alt: string; className?: string; frameIndex?: number; ignored?: boolean }

const listeners = new Set<() => void>()
let generation = 0
const snapshot = () => generation
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// WHY: Only a content refresh should reacquire mounted tiles, never a session or access withdrawal.
export function refreshPeopleThumbnails() {
  clearPeopleThumbnails()
  generation++
  for (const listener of listeners) listener()
}

export default function Thumbnail({ id, alt, className, frameIndex, ignored }: ThumbnailProps) {
  const revision = useSyncExternalStore(subscribe, snapshot, snapshot)
  return (
    <span className={cn('relative block overflow-hidden bg-inset', className)} aria-hidden={alt === '' || undefined}>
      <PrivateThumbnail key={revision} path={faceThumbnailPath({ id, frameIndex, ignored })} alt={alt} acquire={acquirePeopleThumbnail} fallback={
        <span role="img" aria-label={alt} className="flex size-full items-center justify-center text-dim">
          <span aria-hidden="true">Face unavailable</span>
        </span>
      } />
    </span>
  )
}
