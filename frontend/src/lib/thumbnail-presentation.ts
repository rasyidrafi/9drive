import { useCallback, useSyncExternalStore } from 'react'
import { onSessionChange } from './auth'

export type ThumbnailPresentationFile = {
  id: string
  thumbnailVersion?: string | null
  thumbnailPositionX?: number | null
  thumbnailPositionY?: number | null
}

export type ThumbnailPresentation = {
  x: number
  y: number
  thumbnailVersion: string | null
}

/** Fractional focal point from an untrusted DTO value; the center is the default. */
export function normalizeThumbnailCoordinate(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5
}

export function thumbnailObjectPosition(value: { x: number; y: number }): string {
  return `${normalizeThumbnailCoordinate(value.x) * 100}% ${normalizeThumbnailCoordinate(value.y) * 100}%`
}

// An edit can finish with the viewer closed and the gallery tile virtualized.
// Record the previous server state at save time, not on the first render: that
// render might already have a newer version from another tab or device.
type Entry = { value: ThumbnailPresentation; previous: ThumbnailPresentation; original: ThumbnailPresentation }
const entries = new Map<string, Entry>()
const listeners = new Map<string, Set<() => void>>()

function same(a: ThumbnailPresentation, b: ThumbnailPresentation) {
  return a.thumbnailVersion === b.thumbnailVersion && a.x === b.x && a.y === b.y
}

export function publishThumbnailPresentation(fileId: string, value: ThumbnailPresentation, previous: ThumbnailPresentation) {
  const last = entries.get(fileId)
  const original = last && same(last.value, previous) ? last.original : previous
  entries.set(fileId, { value, previous, original })
  listeners.get(fileId)?.forEach(update => update())
}

export function clearThumbnailPresentations(ids?: readonly string[]) {
  for (const id of ids ?? entries.keys()) {
    if (entries.delete(id)) listeners.get(id)?.forEach(update => update())
  }
}

onSessionChange(() => clearThumbnailPresentations())

export function useThumbnailPresentation(file: ThumbnailPresentationFile): ThumbnailPresentation {
  const { id } = file
  const subscribe = useCallback((update: () => void) => {
    let set = listeners.get(id)
    if (!set) listeners.set(id, set = new Set())
    set.add(update)
    return () => {
      set.delete(update)
      if (!set.size) listeners.delete(id)
    }
  }, [id])
  const snapshot = () => entries.get(id)
  const entry = useSyncExternalStore(subscribe, snapshot, snapshot)
  const server = {
    x: normalizeThumbnailCoordinate(file.thumbnailPositionX),
    y: normalizeThumbnailCoordinate(file.thumbnailPositionY),
    thumbnailVersion: file.thumbnailVersion ?? null,
  }
  return entry && (same(server, entry.original) || same(server, entry.previous)) ? entry.value : server
}
