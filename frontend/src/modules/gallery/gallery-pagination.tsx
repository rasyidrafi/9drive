import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import type { UseGalleryFeedResult } from '@/lib/use-gallery-feed'

export function GalleryPagination({ feed }: { feed: UseGalleryFeedResult }) {
  const { loadMore, hasMore, loadingMore } = feed
  const hasError = (feed.error ?? '') !== ''
  const sentinelRef = useRef<HTMLDivElement>(null)
  const busy = feed.loading || loadingMore

  useEffect(() => {
    if (!hasMore || busy || hasError) return
    const node = sentinelRef.current
    if (!node || !('IntersectionObserver' in window)) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) loadMore()
    }, { rootMargin: '600px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasMore, busy, hasError, feed.files.length, loadMore])

  return <>
    {hasMore && <div ref={sentinelRef} className="gallery-sentinel" aria-hidden="true" />}
    <GalleryMoreButton feed={feed} hasError={hasError} busy={busy} />
  </>
}

function GalleryMoreButton({ feed, hasError, busy }: { feed: UseGalleryFeedResult; hasError: boolean; busy: boolean }) {
  const [focused, setFocused] = useState(false)
  const available = feed.hasMore || hasError
  if (!available && !focused) return <p className="gallery-end" role="status">End of gallery</p>

  function requestMore() {
    if (busy) return
    if (feed.hasMore) feed.loadMore()
    else if (hasError) feed.reload()
  }

  const label = moreButtonLabel({ hasError, hasMore: feed.hasMore })
  return <div className="gallery-message">
    {hasError && <p role="alert">Couldn't load more photos or videos. The items above are unchanged.</p>}
    <Button type="button" variant={available ? 'outline' : 'ghost'}
      aria-disabled={busy || !available || undefined} tabIndex={available ? undefined : -1}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onClick={requestMore}>
      {feed.loadingMore ? <Skeleton variant="inline" label="Loading more…" /> : label}
    </Button>
  </div>
}

function moreButtonLabel({ hasError, hasMore }: { hasError: boolean; hasMore: boolean }) {
  if (hasError) return 'Try again'
  return hasMore ? 'Show more' : 'End of gallery'
}
