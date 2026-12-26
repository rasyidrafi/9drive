import { requestThumbnail } from './api'
import { createThumbnailCache } from './thumbnail-cache'
import { canReuseSession, thumbnailReuse } from './thumbnail-policy'
import { createThumbnailScheduler } from './thumbnail-scheduler'

type Connection = { saveData?: boolean; effectiveType?: string }

function mediumBudget() {
  if (typeof navigator === 'undefined') return { limit: 2, prefetch: true }
  const connection = (navigator as Navigator & { connection?: Connection }).connection
  const saveData =
    connection?.saveData === true ||
    connection?.effectiveType === '2g' ||
    connection?.effectiveType === 'slow-2g'
  return { limit: saveData ? 1 : 2, prefetch: !saveData }
}

const scheduler = createThumbnailScheduler({
  request: requestThumbnail,
  budget: mediumBudget,
  observeNetwork: true,
  maxAttempts: 3,
  maxElapsedMs: 20_000,
  requestTimeoutMs: 8_000,
})

const BYTES_PER_MIB = 1_048_576
const MEDIUM_CACHE_LIMIT_MIB = 24
const cache = createThumbnailCache({
  schedule: scheduler.schedule,
  endpoint: 'medium',
  profileEdge: 1600,
  maxBytes: MEDIUM_CACHE_LIMIT_MIB * BYTES_PER_MIB,
  maxEntries: 2,
  reuse: thumbnailReuse,
  canReuse: canReuseSession,
})

export function mediumPath(file: { id: string; thumbnailVersion: string }) {
  return `/files/${encodeURIComponent(file.id)}/medium?v=${encodeURIComponent(file.thumbnailVersion)}`
}

export const acquireMedium = cache.acquire
export const clearMediumImages = cache.clear
export const invalidateMediumImage = cache.invalidate
export const getMediumCacheStats = cache.stats
