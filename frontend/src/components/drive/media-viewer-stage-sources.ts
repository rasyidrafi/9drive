import { useLayoutEffect } from 'react'
import { acquireMedium, mediumPath } from '@/lib/medium-cache'
import { acquireThumbnail, type ThumbnailLease } from '@/lib/thumbnail-cache'
import { thumbnailPath } from '@/lib/thumbnail-policy'
import { useThumbnailPresentation } from '@/lib/thumbnail-presentation'
import type { Media } from './media-viewer-types'
import type { StageMediaState } from './media-viewer-stage-state'

const thumbnailConflictStatus = 409

export function useStagePaths(file: Media, recovery?: Media['presentation']) {
  const presentation = useThumbnailPresentation(file)
  const thumbnail = thumbnailPath({ id: file.id, thumbnailVersion: presentation.thumbnailVersion ?? file.thumbnailVersion,
    presentation: recovery })
  const medium = mediumPath(file)
  return { presentation, thumbnail, medium }
}

function isInvalidatedThumbnail(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    (('name' in error && error.name === 'AbortError') ||
      ('code' in error && error.code === 'THUMBNAIL_VERSION_STALE') ||
      ('status' in error && error.status === thumbnailConflictStatus))
  )
}

function subscribeThumbnailLease({
  thumbnail,
  invalidate,
  setThumb,
  setThumbReady,
}: {
  thumbnail: string
  invalidate: () => void
  setThumb: StageMediaState['setThumb']
  setThumbReady: StageMediaState['setThumbReady']
}) {
  let active = true
  let delivered = false
  let lease: ThumbnailLease
  try {
    lease = acquireThumbnail(thumbnail, 'visible')
  } catch {
    return undefined
  }
  const current = lease
  void current.invalidated.then(() => {
    if (!active) return
    setThumb('')
    setThumbReady(false)
    if (delivered) invalidate()
    current.release()
  })
  void current.ready.then(
    (url) => {
      if (!active || current.url !== url) return
      delivered = true
      setThumb(url)
    },
    (error) => {
      if (active && isInvalidatedThumbnail(error)) invalidate()
    },
  )
  const release = () => {
    active = false
    current.release()
  }
  if (current.url === null) return release
  if (current.url) {
    delivered = true
    setThumb(current.url)
    setThumbReady(true)
  }
  return release
}

export function useThumbnailLease({
  thumbnail,
  invalidated,
  invalidate,
  state,
}: {
  thumbnail: string
  invalidated: boolean
  invalidate: () => void
  state: StageMediaState
}) {
  const { setThumb, setThumbReady } = state
  useLayoutEffect(() => {
    setThumb('')
    setThumbReady(false)
    if (invalidated || !thumbnail) return
    return subscribeThumbnailLease({ thumbnail, invalidate, setThumb, setThumbReady })
  }, [invalidate, invalidated, setThumb, setThumbReady, thumbnail])
}

type MediumLeaseOptions = {
  medium: string
  invalidate: () => void
  setPreview: StageMediaState['setPreview']
  setPreviewReady: StageMediaState['setPreviewReady']
  setMediumFailed: StageMediaState['setMediumFailed']
}

function subscribeMediumLease({
  medium,
  invalidate,
  setPreview,
  setPreviewReady,
  setMediumFailed,
}: MediumLeaseOptions) {
  let active = true
  let delivered = false
  let lease: ThumbnailLease
  try {
    lease = acquireMedium(medium, 'visible')
  } catch {
    setMediumFailed(true)
    return undefined
  }
  const current = lease
  void current.invalidated.then(() => {
    if (!active) return
    setPreview('')
    setPreviewReady(false)
    if (delivered) invalidate()
    current.release()
  })
  const warmUrl = current.url
  if (warmUrl !== null && warmUrl !== '') {
    delivered = true
    setPreview(warmUrl)
    setPreviewReady(true)
  }
  void current.ready.then(
    (url) => {
      if (!active || current.url !== url) return
      delivered = true
      setPreview(url)
    },
    (error) => {
      if (!active) return
      if (isInvalidatedThumbnail(error)) invalidate()
      else setMediumFailed(true)
    },
  )
  return () => {
    active = false
    current.release()
  }
}

export function useMediumLease({
  medium,
  video,
  invalidated,
  mediumFailed,
  invalidate,
  state,
}: {
  medium: string
  video: boolean
  invalidated: boolean
  mediumFailed: boolean
  invalidate: () => void
  state: StageMediaState
}) {
  const { setPreview, setPreviewReady, setMediumFailed } = state
  useLayoutEffect(() => {
    if (video || invalidated || mediumFailed) return
    return subscribeMediumLease({
      medium,
      invalidate,
      setPreview,
      setPreviewReady,
      setMediumFailed,
    })
  }, [
    invalidate,
    invalidated,
    medium,
    mediumFailed,
    setMediumFailed,
    setPreview,
    setPreviewReady,
    video,
  ])
}
