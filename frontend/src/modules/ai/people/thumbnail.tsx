import { useEffect, useRef, useState } from 'react'
import { apiBlob } from '@/lib/api'
import { createThumbnailQueue } from '@/lib/thumbnail-queue'
import { faceThumbnailPath } from './api'
import { cn } from '@/lib/utils'

const enqueue = createThumbnailQueue(3)

type ThumbnailProps = { id: string; alt: string; className?: string }

/**
 * Authenticated private WebP face crop. Loads near the viewport through the
 * shared thumbnail queue, keeps the object URL only for this mounted tile,
 * and renders nothing (never a broken image) when the crop is unavailable.
 */
export default function Thumbnail({ id, alt, className }: ThumbnailProps) {
  const container = useRef<HTMLSpanElement>(null)
  const [src, setSrc] = useState('')
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let url = ''
    setSrc('')
    setFailed(false)
    const load = () => enqueue(async () => {
      try {
        const blob = await apiBlob(faceThumbnailPath(id), { signal })
        if (!signal.aborted && blob.type.startsWith('image/')) {
          url = URL.createObjectURL(blob)
          setSrc(url)
        }
      } catch {
        // A missing or revoked face crop must not break the surrounding layout.
        if (!signal.aborted) setFailed(true)
      }
    }, signal)
    if (!('IntersectionObserver' in window)) {
      load()
      return () => {
        controller.abort()
        if (url) URL.revokeObjectURL(url)
      }
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return
      observer.disconnect()
      load()
    }, { rootMargin: '200px' })
    if (container.current) observer.observe(container.current)
    return () => {
      observer.disconnect()
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [id])

  return (
    <span ref={container} className={cn('relative block overflow-hidden bg-inset', className)} aria-hidden={alt === '' || undefined}>
      {src
        ? <img src={src} alt={alt} draggable={false} decoding="async" className="size-full object-cover" onError={() => setSrc('')} />
        : failed
          ? <span role="img" aria-label={alt} className="flex size-full items-center justify-center text-dim"><span aria-hidden="true">Face unavailable</span></span>
          : <span aria-hidden="true" className="block size-full animate-pulse bg-inset" />}
    </span>
  )
}
