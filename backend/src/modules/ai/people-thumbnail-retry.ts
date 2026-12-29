const BASE_RETRY_MS = 60_000
const MAX_RETRY_MS = 1_800_000
const MAX_RETRY_ENTRIES = 4_096
const MAX_RETRY_EXPONENT = Math.ceil(Math.log2(MAX_RETRY_MS / BASE_RETRY_MS))

type Retry = { attempts: number; retryAt: number }
const retries = new Map<string, Retry>()

function retryKey(userId: string, faceId: string) {
  return JSON.stringify([userId, faceId])
}

export function thumbnailRetryAt(userId: string, faceId: string) {
  return retries.get(retryKey(userId, faceId))?.retryAt
}

export function recordThumbnailSuccess(userId: string, faceId: string) {
  retries.delete(retryKey(userId, faceId))
}

export function recordThumbnailFailure({
  userId,
  faceId,
  now = Date.now(),
}: {
  userId: string
  faceId: string
  now?: number
}) {
  const key = retryKey(userId, faceId)
  const previous = retries.get(key)
  const attempts = previous && previous.retryAt + MAX_RETRY_MS >= now ? previous.attempts + 1 : 1
  const retryAt =
    now + Math.min(BASE_RETRY_MS * 2 ** Math.min(attempts - 1, MAX_RETRY_EXPONENT), MAX_RETRY_MS)
  retries.delete(key)
  retries.set(key, { attempts, retryAt })
  while (retries.size > MAX_RETRY_ENTRIES) {
    const oldest = retries.keys().next().value
    if (oldest === undefined) break
    retries.delete(oldest)
  }
  return retryAt
}
