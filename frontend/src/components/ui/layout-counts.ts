import { createContext, useContext, useLayoutEffect } from 'react'

const MAX_LAYOUT_COUNTS = 80

// WHY: Only geometry survives route changes. Never cache names, thumbnails or API results.
export const LayoutCounts = createContext<Map<string, number> | null>(null)

type LayoutEstimate = { resolved?: number; fallback: number }

export function useLayoutCount(key: string | null, { resolved, fallback }: LayoutEstimate) {
  const counts = useContext(LayoutCounts)
  const hasKey = key !== null && key !== ''
  useLayoutEffect(() => {
    if (!counts || !hasKey || resolved === undefined) return
    counts.delete(key)
    if (counts.size >= MAX_LAYOUT_COUNTS) {
      const oldest = counts.keys().next()
      if (!oldest.done) counts.delete(oldest.value)
    }
    counts.set(key, resolved)
  }, [counts, hasKey, key, resolved])
  return resolved ?? (hasKey ? counts?.get(key) : undefined) ?? fallback
}
