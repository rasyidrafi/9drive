const MAX_HINTS = 256
const HINT_TTL_MS = 60_000

type Hint = { id: string; userId: string; expires: number; pending: boolean }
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
    if (hints.has(key) || hints.size >= MAX_HINTS) continue
    hints.set(key, { id, userId, expires: now + HINT_TTL_MS, pending: true })
    added = true
  }
  if (added) wake?.()
}

export function takeThumbnailHints(limit: number) {
  const now = Date.now()
  const result: { id: string; userId: string }[] = []
  for (const [key, hint] of hints) {
    if (hint.expires <= now) { hints.delete(key); continue }
    if (!hint.pending) continue
    hint.pending = false
    result.push({ id: hint.id, userId: hint.userId })
    if (result.length >= limit) break
  }
  return result
}

export function hasThumbnailHints() {
  const now = Date.now()
  return [...hints.values()].some(hint => hint.pending && hint.expires > now)
}
