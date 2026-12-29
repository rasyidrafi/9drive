import { useEffect, useState } from 'react'
import { readBrowserArtifact, sha256 } from '@/lib/browser-artifact'
import { fitsProfile } from '@/lib/thumbnail-cache-resource'
import { posterKey, saveThumbnail, storedThumbnail, thumbnailBinding, thumbnailIndex } from '@/lib/thumbnail-database'
import { canReuseSession, thumbnailReuse } from '@/lib/thumbnail-policy'
import { webpDimensions } from '@/lib/thumbnail-webp'
import type { PosterGrant } from '@/lib/video-index'

const maxBytes = 2_097_152
const edge = 1280
const timeoutMs = 10_000

function current(binding: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (binding !== thumbnailBinding() || !canReuseSession()) throw new DOMException('Session changed', 'AbortError')
}

async function posterBlob(grant: PosterGrant, signal: AbortSignal) {
  const binding = thumbnailBinding()
  if (binding === undefined || grant.bytes > maxBytes) return
  current(binding, signal)
  const cover = { id: posterKey(grant.id), revision: grant.revision, bytes: grant.bytes }
  const index = thumbnailReuse ? await thumbnailIndex([cover.id], binding) : undefined
  const hit = index && await storedThumbnail(index, cover)
  if (hit && await sha256(await hit.arrayBuffer()) === grant.digest && fitsProfile(await webpDimensions(hit), edge)) {
    current(binding, signal)
    return hit
  }
  current(binding, signal)
  const data = await readBrowserArtifact(grant, { signal, limit: maxBytes })
  const blob = new Blob([data], { type: 'image/webp' })
  if (!fitsProfile(await webpDimensions(blob), edge)) return
  current(binding, signal)
  if (index) void saveThumbnail(index, { cover, blob })
  return blob
}

export function useVideoPoster({ posterGrant, poster, initialPoster }: {
  posterGrant?: PosterGrant; poster?: string; initialPoster?: string
}) {
  const [loaded, setLoaded] = useState<{ grant: PosterGrant; url?: string }>()
  useEffect(() => {
    if (!posterGrant) return
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), timeoutMs)
    let url: string | undefined
    let disposed = false
    void posterBlob(posterGrant, controller.signal).catch(() => undefined).then(blob => {
      clearTimeout(timeout)
      if (disposed) return
      if (blob && !controller.signal.aborted) url = URL.createObjectURL(blob)
      setLoaded({ grant: posterGrant, url })
    })
    return () => {
      disposed = true
      clearTimeout(timeout)
      controller.abort()
      if (url !== undefined) URL.revokeObjectURL(url)
    }
  }, [posterGrant])
  if (!posterGrant) return poster
  return loaded?.grant === posterGrant ? loaded.url ?? poster : initialPoster
}
