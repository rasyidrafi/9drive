import { useEffect } from 'react'
import { acquireMedium, mediumPath } from '@/lib/medium-cache'
import { acquireThumbnail, type ThumbnailLease } from '@/lib/thumbnail-cache'
import { thumbnailPath, thumbnailReuse } from '@/lib/thumbnail-policy'
import type { Direction, Media, MediaViewerProps } from './media-viewer-types'

function isDirection(value: number): value is Direction {
  return value === 1 || value === -1
}

function isMediaPosition(position: number, count: number) {
  return position >= 0 && position < count
}

function hasThumbnailVersion(file: Media | undefined): file is Media {
  return typeof file?.thumbnailVersion === 'string' && file.thumbnailVersion !== ''
}

export function directionalPrefetchIndices({
  index,
  count,
  direction,
  distance = 2,
}: {
  index: number
  count: number
  direction: Direction
  distance?: number
}): number[] {
  if (!isDirection(direction)) return []
  if (!Number.isInteger(index) || !Number.isInteger(count) || !isMediaPosition(index, count))
    return []
  const positions: number[] = []
  const steps = Math.max(1, Math.floor(distance))
  for (let offset = 1; offset <= steps; offset++) {
    const position = index + direction * offset
    if (!isMediaPosition(position, count)) break
    positions.push(position)
  }
  return positions
}

function useThumbnailPrefetch(prefetchKey: string) {
  useEffect(() => {
    const leases: ThumbnailLease[] = []
    if (prefetchKey) {
      for (const path of prefetchKey.split('\n')) {
        const lease = acquireThumbnail(path, 'prefetch')
        leases.push(lease)
        void lease.invalidated.then(() => lease.release())
      }
    }
    return () => {
      for (const lease of leases) lease.release()
    }
  }, [prefetchKey])
}

function useMediumPrefetch(prefetchPath: string) {
  useEffect(() => {
    if (!prefetchPath) return
    const lease = acquireMedium(prefetchPath, 'prefetch')
    void lease.invalidated.then(() => lease.release())
    return () => lease.release()
  }, [prefetchPath])
}

function mediumCandidate(file: Media | undefined) {
  return thumbnailReuse && hasThumbnailVersion(file) && file.mimeType?.startsWith('image/') &&
    (!file.presentation || file.presentation.outcome === 'NORMAL') ? mediumPath(file) : ''
}

export function useMediaPrefetch(
  { index, count, fileAt }: Pick<MediaViewerProps, 'index' | 'count'> & { fileAt: (index: number) => Media | undefined },
  direction: Direction,
) {
  const prefetchPaths: string[] = []
  for (const position of directionalPrefetchIndices({ index, count, direction })) {
    const candidate = fileAt(position)
    if (hasThumbnailVersion(candidate)) {
      const path = thumbnailPath(candidate)
      if (path) prefetchPaths.push(path)
    }
  }
  const prefetchKey = prefetchPaths.join('\n')
  useThumbnailPrefetch(prefetchKey)
  const adjacentIndex = index + direction
  const adjacent = isMediaPosition(adjacentIndex, count) ? fileAt(adjacentIndex) : undefined
  // WHY: Videos must not cause speculative body or playback-token requests.
  useMediumPrefetch(mediumCandidate(adjacent))
}
