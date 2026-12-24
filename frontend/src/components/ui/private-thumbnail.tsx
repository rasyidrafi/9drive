import { useEffect, useRef, useState, type ReactNode } from 'react'
import { apiBlob } from '@/lib/api'
import { createThumbnailQueue } from '@/lib/thumbnail-queue'

const enqueue = createThumbnailQueue(3)

type Props = { path: string; alt: string; fallback: ReactNode }

// Reset synchronously when a virtualized tile is reused for another file.
export function PrivateThumbnail(props: Props) {
  return <Tile key={props.path} {...props} />
}

function Tile({ path, alt, fallback }: Props) {
  const image = useRef<HTMLImageElement>(null)
  const [phase, setPhase] = useState<'pending' | 'ready' | 'failed'>('pending')

  useEffect(() => {
    const element = image.current!
    const controller = new AbortController()
    const { signal } = controller
    let url: string | undefined
    const load = () => enqueue(async () => {
      try {
        const blob = await apiBlob(path, { signal })
        if (signal.aborted) return
        if (!blob.type.startsWith('image/')) throw new Error('Invalid thumbnail')
        url = URL.createObjectURL(blob)
        // Decode the displayed element, not a separate preloader. Keep the
        // placeholder opaque until this exact image is ready to paint.
        element.src = url
        await element.decode()
        if (!signal.aborted) setPhase('ready')
      } catch {
        if (!signal.aborted) {
          if (url) URL.revokeObjectURL(url)
          url = undefined
          setPhase('failed')
        }
      }
    }, signal)

    let observer: IntersectionObserver | undefined
    if ('IntersectionObserver' in window) {
      observer = new IntersectionObserver(([entry]) => {
        if (!entry.isIntersecting) return
        observer?.disconnect()
        load()
      }, { rootMargin: '200px' })
      observer.observe(element)
    } else load()

    return () => {
      observer?.disconnect()
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [path])

  if (phase === 'failed') return fallback
  return (
    <span className="private-thumbnail" data-ready={phase === 'ready'}>
      <img ref={image} alt={alt} draggable={false} decoding="async" />
      <span aria-hidden="true" className="skeleton-thumbnail" />
    </span>
  )
}
