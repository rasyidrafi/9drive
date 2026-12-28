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

const CENTER = 0.5
const PERCENT_SCALE = 100

export function normalizeThumbnailCoordinate(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : CENTER
}

export function thumbnailObjectPosition(value: { x: number; y: number }): string {
  return `${normalizeThumbnailCoordinate(value.x) * PERCENT_SCALE}% ${normalizeThumbnailCoordinate(value.y) * PERCENT_SCALE}%`
}

// WHY: A tile's first render after a save may already reflect a newer remote edit.
type Entry = {
  value: ThumbnailPresentation
  previous: ThumbnailPresentation
  original: ThumbnailPresentation
}
const entries = new Map<string, Entry>()
const listeners = new Map<string, Set<() => void>>()

function same(left: ThumbnailPresentation, right: ThumbnailPresentation) {
  return (
    left.thumbnailVersion === right.thumbnailVersion && left.x === right.x && left.y === right.y
  )
}

type PresentationUpdate = { value: ThumbnailPresentation; previous: ThumbnailPresentation }
const saveListeners = new Set<(fileId: string, value: ThumbnailPresentation) => void>()

export function onThumbnailPresentationSaved(listener: (fileId: string, value: ThumbnailPresentation) => void) {
  saveListeners.add(listener)
  return () => { saveListeners.delete(listener) }
}

export function publishThumbnailPresentation(
  fileId: string,
  { value, previous }: PresentationUpdate,
) {
  const last = entries.get(fileId)
  const original = last && same(last.value, previous) ? last.original : previous
  entries.set(fileId, { value, previous, original })
  listeners.get(fileId)?.forEach((update) => update())
  saveListeners.forEach(listener => listener(fileId, value))
}

export function clearThumbnailPresentations(ids?: readonly string[]) {
  for (const id of ids ?? entries.keys()) {
    if (entries.delete(id)) listeners.get(id)?.forEach((update) => update())
  }
}

onSessionChange(() => clearThumbnailPresentations())

export function useThumbnailPresentation(file: ThumbnailPresentationFile): ThumbnailPresentation {
  const { id } = file
  const subscribe = useCallback(
    (update: () => void) => {
      let set = listeners.get(id)
      if (!set) listeners.set(id, (set = new Set()))
      set.add(update)
      return () => {
        set.delete(update)
        if (!set.size) listeners.delete(id)
      }
    },
    [id],
  )
  const snapshot = () => entries.get(id)
  const entry = useSyncExternalStore(subscribe, snapshot, snapshot)
  const focalX = normalizeThumbnailCoordinate(file.thumbnailPositionX)
  const focalY = normalizeThumbnailCoordinate(file.thumbnailPositionY)
  const server: ThumbnailPresentation = {
    'x': focalX,
    'y': focalY,
    thumbnailVersion: file.thumbnailVersion ?? null,
  }
  return entry && (same(server, entry.original) || same(server, entry.previous))
    ? entry.value
    : server
}
