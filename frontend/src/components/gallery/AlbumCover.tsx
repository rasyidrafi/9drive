import { useEffect, useRef, useState } from 'react'
import { Images } from 'lucide-react'
import { PrivateThumbnail } from '@/components/ui/private-thumbnail'
import { apiFetch } from '@/lib/api'
import { createThumbnailQueue } from '@/lib/thumbnail-queue'

const enqueue = createThumbnailQueue(2)

// Albums expose a count, not a cover. Resolve only visible, nonempty albums.
export function AlbumCover({ id, count }: { id: string; count: number }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [cover, setCover] = useState<string>()
  useEffect(() => {
    if (!count) { setCover(undefined); return }
    const controller = new AbortController()
    const { signal } = controller
    let observer: IntersectionObserver | undefined
    function load() {
      observer?.disconnect()
      enqueue(async () => {
        try {
          const query = new URLSearchParams({ albumId: id, limit: '1' })
          const page = await apiFetch<{ files: { id: string }[] }>(`/gallery?${query}`, { signal })
          if (!signal.aborted) setCover(page.files[0]?.id)
        } catch {
          if (!signal.aborted) setCover(undefined)
        }
      }, signal)
    }
    if ('IntersectionObserver' in window) {
      observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) load() })
      observer.observe(ref.current!)
    } else load()
    return () => { observer?.disconnect(); controller.abort() }
  }, [id, count])
  const fallback = <Images size={15} />
  return <span ref={ref} aria-hidden="true" className="album-cover">
    {cover && count > 0 ? <PrivateThumbnail path={`/files/${encodeURIComponent(cover)}/thumbnail`} alt="" fallback={fallback} /> : fallback}
  </span>
}
