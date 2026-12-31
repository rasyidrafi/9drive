import { useEffect } from 'react'
import { getStoredUser } from '@/lib/auth'
import { type MediaManifest, useVideoManifest } from '@/lib/media-manifest'
import { animationMimeType } from './animation-decode'
import { useStageAccess } from './media-viewer-stage-access'
import { useStagePan } from './media-viewer-stage-pan'
import { useMediumLease, useStagePaths, useThumbnailLease } from './media-viewer-stage-sources'
import {
  layerRanks,
  type StageMediaState,
  type StageRefs,
  useStageInvalidation,
  useStageMediaState,
  useStageRefs,
} from './media-viewer-stage-state'
import type { Media } from './media-viewer-types'

export function animationMime(file: Media) {
  const mime = (file.mimeType ?? '').split(';', 1)[0].trim().toLowerCase()
  const supported = animationMimeType(mime)
  if (supported !== undefined) return supported
  if (
    mime &&
    mime !== 'application/octet-stream' &&
    mime !== 'binary/octet-stream' &&
    mime !== 'image/*'
  )
    return undefined
  const extension = file.name.toLowerCase().match(/\.(gif|webp)$/)?.[1]
  return extension !== undefined ? `image/${extension}` : undefined
}


function getLayerRank(state: StageMediaState) {
  if (state.originalReady) return layerRanks.original
  if (state.previewReady) return layerRanks.medium
  if (state.thumbReady) return layerRanks.thumbnail
  return 0
}

function getAccountId() {
  try {
    return getStoredUser()?.id
  } catch {
    /* WHY: Unavailable outside a private session. */
    return undefined
  }
}

function useStageSources({ file, checking }: { file: Media; checking: boolean }) {
  const refs = useStageRefs()
  const state = useStageMediaState()
  const paths = useStagePaths(file)
  const video = !!file.mimeType?.startsWith('video/')
  const invalidate = useStageInvalidation({ refs, state })
  useThumbnailLease({
    thumbnail: paths.thumbnail,
    invalidated: state.invalidated,
    invalidate,
    state,
  })
  useMediumLease({
    medium: paths.medium,
    video,
    invalidated: state.invalidated || checking,
    mediumFailed: state.mediumFailed,
    invalidate,
    state,
  })
  return { paths, refs, state, invalidate, video }
}

const PREPARING_ACCESS_REFRESH_MS = 480_000

function usePreparingAccessRefresh(pending: boolean, retry: () => void) {
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(retry, PREPARING_ACCESS_REFRESH_MS)
    return () => clearTimeout(timer)
  }, [pending, retry])
}

function previewManifestInput(video: boolean, access: StageMediaState['access']) {
  if (!video || !access) return
  return access.url
}

function useStageView({
  video,
  zoom,
  presentation,
  refs,
  state,
}: {
  video: boolean
  zoom: number
  presentation: ReturnType<typeof useStagePaths>['presentation']
  refs: StageRefs
  state: StageMediaState
}) {
  const rank = getLayerRank(state)
  const { pan, clamp } = useStagePan({ image: refs.image, zoom, rank })
  const { manifest, retry: retryManifest } = useVideoManifest(
    previewManifestInput(video, state.access),
    presentation.thumbnailVersion,
  )
  const manifestSources = manifest as Partial<MediaManifest>
  const accountId = getAccountId()
  const ready = rank !== 0 || (video && state.access !== undefined)
  return { rank, pan, clamp, manifestSources, manifestState: manifest.state, retryManifest, accountId, ready }
}

export function useStageRuntime({
  file,
  zoom,
  checking,
}: {
  file: Media
  checking: boolean
  zoom: number
}) {
  const sources = useStageSources({ file, checking })
  const { video } = sources
  const access = useStageAccess({
    fileId: file.id,
    requireOriginal: video || animationMime(file) !== undefined,
    zoom,
    refs: sources.refs,
    state: sources.state,
    invalidate: sources.invalidate,
  })
  const view = useStageView({
    video,
    zoom,
    presentation: sources.paths.presentation,
    refs: sources.refs,
    state: sources.state,
  })
  usePreparingAccessRefresh(view.manifestState === 'pending', access.retry)
  return { ...sources, ...access, ...view }
}

export type StageRuntime = ReturnType<typeof useStageRuntime>
