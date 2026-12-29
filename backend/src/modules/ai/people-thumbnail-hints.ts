const MAX_HINTS = 256
const HINT_TTL_MS = 60_000
const MAX_HINT_LIFETIME_MS = 3_600_000

type Hint = {
  id: string
  userId: string
  createdAt: number
  expires: number
  availableAt: number
  pending: boolean
}
const hints = new Map<string, Hint>()
let wake: (() => void) | undefined

export function registerThumbnailHintWake(callback: () => void) {
  wake = callback
}

export function hintVisibleCovers(userId: string, ids: string[]) {
  const now = Date.now()
  for (const [key, hint] of hints) if (hint.expires <= now) hints.delete(key)
  let added = false
  for (const id of ids) {
    const key = JSON.stringify([userId, id])
    if (hints.has(key)) continue
    if (hints.size >= MAX_HINTS) {
      const replaceable = [...hints].find(([, hint]) => !hint.pending || hint.availableAt > now)
      if (!replaceable) continue
      hints.delete(replaceable[0])
    }
    hints.set(key, {
      id,
      userId,
      createdAt: now,
      expires: now + HINT_TTL_MS,
      availableAt: now,
      pending: true,
    })
    added = true
  }
  if (added) wake?.()
}

export function takeThumbnailHints(limit: number) {
  const now = Date.now()
  const result: { id: string; userId: string }[] = []
  for (const [key, hint] of hints) {
    if (hint.expires <= now) {
      hints.delete(key)
      continue
    }
    if (!hint.pending || hint.availableAt > now) continue
    hint.pending = false
    result.push({ id: hint.id, userId: hint.userId })
    if (result.length >= limit) break
  }
  return result
}

export function hasThumbnailHints() {
  const now = Date.now()
  return [...hints.values()].some(
    (hint) => hint.pending && hint.availableAt <= now && hint.expires > now,
  )
}

export function deferThumbnailHint({
  userId,
  id,
  retryAt,
}: {
  userId: string
  id: string
  retryAt: number
}) {
  const key = JSON.stringify([userId, id])
  const hint = hints.get(key)
  if (!hint) return
  hint.pending = true
  hint.availableAt = retryAt
  hint.expires = Math.min(
    hint.createdAt + MAX_HINT_LIFETIME_MS,
    Math.max(hint.expires, retryAt + HINT_TTL_MS),
  )
}

export function nextThumbnailHintAt() {
  const now = Date.now()
  let nextAt: number | undefined
  for (const [key, hint] of hints) {
    if (hint.expires <= now) {
      hints.delete(key)
      continue
    }
    if (!hint.pending) continue
    nextAt = nextAt === undefined ? hint.availableAt : Math.min(nextAt, hint.availableAt)
  }
  return nextAt
}
