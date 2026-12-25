import { requestThumbnail } from './api'
import { createThumbnailCache } from './thumbnail-cache'
import { canReuseSession, thumbnailReuse } from './thumbnail-policy'
import { createThumbnailScheduler } from './thumbnail-scheduler'

type Connection = { saveData?: boolean; effectiveType?: string }

// At most one speculative medium request, and at most two medium requests in
// total. Visible requests preempt speculation in the shared scheduler.
function mediumBudget() {
  if (typeof navigator === 'undefined') return { limit: 2, prefetch: true }
  const connection = (navigator as Navigator & { connection?: Connection }).connection
  const saveData = connection?.saveData || connection?.effectiveType === '2g' || connection?.effectiveType === 'slow-2g'
  return { limit: saveData ? 1 : 2, prefetch: !saveData }
}

const scheduler = createThumbnailScheduler({
  request: requestThumbnail, budget: mediumBudget, observeNetwork: true,
  maxAttempts: 3, maxElapsedMs: 20_000, requestTimeoutMs: 8_000,
})

// A full 1600px RGBA decode can use ~10 MiB. Include the blob and decoded
// pixels in the LRU budget; active leases are released on navigation/close.
const cache = createThumbnailCache({
  schedule: scheduler.schedule, endpoint: 'medium', profileEdge: 1600,
  maxBytes: 24 * 1024 * 1024, maxEntries: 2,
  reuse: thumbnailReuse, canReuse: canReuseSession,
})

export function mediumPath(file: { id: string; thumbnailVersion: string }) {
  return `/files/${encodeURIComponent(file.id)}/medium?v=${encodeURIComponent(file.thumbnailVersion)}`
}

export const acquireMedium = cache.acquire
export const clearMediumImages = cache.clear
export const invalidateMediumImage = cache.invalidate
export const getMediumCacheStats = cache.stats
