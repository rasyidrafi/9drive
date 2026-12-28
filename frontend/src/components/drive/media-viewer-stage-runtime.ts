import { getStoredUser } from '@/lib/auth'
import { type MediaManifest, useInitialVideoSources, useMediaManifest } from '@/lib/media-manifest'
import { animationMimeType } from './animation-decode'
import type { Media } from './media-viewer-types'
import { useStageAccess } from './media-viewer-stage-access'
import { useStagePan } from './media-viewer-stage-pan'
import {
  layerRanks,
  type StageMediaState,
  type StageRefs,
  useStageInvalidation,
  useStageMediaState,
  useStageRefs,
} from './media-viewer-stage-state'
import { useMediumLease, useStagePaths, useThumbnailLease } from './media-viewer-stage-sources'

export function animationMime(file: Media) {
  const mime = (file.mimeType ?? '').split(';', 1)[0].trim().toLowerCase()
  const supported = animationMimeType(mime)
  if (supported !== undefined) return supported
  if (mime && mime !== 'application/octet-stream' && mime !== 'binary/octet-stream' && mime !== 'image/*') return undefined
  const extension = file.name.toLowerCase().match(/\.(gif|webp)$/)?.[1]
  return extension !== undefined ? `image/${extension}` : undefined
}

function isVideo(file: Media) {
  return !!file.mimeType?.startsWith('video/')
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

function useStageSources({ file, video }: { file: Media; video: boolean }) {
  const paths = useStagePaths(file)
  const refs = useStageRefs()
  const state = useStageMediaState()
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
    invalidated: state.invalidated,
    mediumFailed: state.mediumFailed,
    invalidate,
    state,
  })
  return { paths, refs, state, invalidate }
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
  const manifest = useMediaManifest(
    video ? state.access?.url : undefined,
    presentation.thumbnailVersion,
  )
  const manifestSources = manifest as Partial<MediaManifest>
  const initialVideo = useInitialVideoSources(video ? state.access?.url : undefined, manifest)
  const accountId = getAccountId()
  const ready = !!rank || (video && !!state.access && !!initialVideo)
  return { rank, pan, clamp, manifestSources, initialVideo, accountId, ready }
}

export function useStageRuntime({ file, zoom }: { file: Media; zoom: number }) {
  const video = isVideo(file)
  const sources = useStageSources({ file, video })
  const access = useStageAccess({
    fileId: file.id,
    requireOriginal: video || animationMime(file) !== undefined,
    zoom,
    refs: sources.refs,
    state: sources.state,
  })
  const view = useStageView({
    video,
    zoom,
    presentation: sources.paths.presentation,
    refs: sources.refs,
    state: sources.state,
  })
  return { video, ...sources, ...access, ...view }
}

export type StageRuntime = ReturnType<typeof useStageRuntime>
