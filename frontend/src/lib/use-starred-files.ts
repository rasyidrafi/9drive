import { useEffect, useState } from 'react'
import { getStoredUser } from './auth'

function readStars(key: string) {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    if (Array.isArray(ids)) return new Set(ids.filter((id): id is string => typeof id === 'string'))
  } catch { /* Ignore an invalid preference without blocking the file browser. */ }
  return new Set<string>()
}

// Device-local preference; never persist file names, metadata or private links.
export function useStarredFiles() {
  const key = `9drive:stars:${getStoredUser()?.id}`
  const [stars, setStars] = useState(() => readStars(key))
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === key || event.key === null) setStars(readStars(key))
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [key])

  function toggleStar(id: string) {
    const next = readStars(key)
    if (!next.delete(id)) next.add(id)
    localStorage.setItem(key, JSON.stringify([...next]))
    setStars(next)
  }
  return { stars, toggleStar }
}
