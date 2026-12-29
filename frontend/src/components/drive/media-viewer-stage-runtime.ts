import { getStoredUser } from '@/lib/auth'
import { type MediaManifest, useInitialVideoSources, useMediaManifest } from '@/lib/media-manifest'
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

function isVideo({ file, preferRecovery, recoveredMime }: { file: Media; preferRecovery: boolean; recoveredMime?: string }) {
  const mimeType = preferRecovery ? recoveredMime ?? file.presentation?.mimeType ?? file.mimeType : file.mimeType
  return !!mimeType?.startsWith('video/')
}

function getLayerRank(state: StageMediaState) {
  if (state.originalReady) return layerRanks.original
  if (state.access?.recovery) return 0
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

function useStageSources({ file, preferRecovery }: { file: Media; preferRecovery: boolean }) {
  const paths = useStagePaths(file)
  const refs = useStageRefs()
  const state = useStageMediaState()
  const video = isVideo({ file, preferRecovery, recoveredMime: state.access?.recovery?.mimeType })
  const restricted = preferRecovery && (file.presentation !== undefined || state.access?.recovery !== undefined)
  const invalidate = useStageInvalidation({ refs, state })
  useThumbnailLease({
    thumbnail: paths.thumbnail,
    invalidated: state.invalidated || restricted,
    invalidate,
    state,
  })
  useMediumLease({
    medium: paths.medium,
    video,
    invalidated: state.invalidated || restricted,
    mediumFailed: state.mediumFailed,
    invalidate,
    state,
  })
  return { paths, refs, state, invalidate, video }
}

function previewManifestInput(video: boolean, access: StageMediaState['access']) {
  return video && !access?.recovery ? access?.url : undefined
}

function stageReady({
  rank,
  video,
  state,
  initialVideo,
}: {
  rank: number
  video: boolean
  state: StageMediaState
  initialVideo: ReturnType<typeof useInitialVideoSources>
}) {
  return rank !== 0 || (video && state.access !== undefined && initialVideo !== undefined)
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
  const loadedManifest = useMediaManifest(
    previewManifestInput(video, state.access),
    presentation.thumbnailVersion,
  )
  const manifest = state.access?.recovery ? { state: 'original' as const } : loadedManifest
  const manifestSources = manifest as Partial<MediaManifest>
  const initialVideo = useInitialVideoSources(video ? state.access?.url : undefined, manifest)
  const accountId = getAccountId()
  const ready = stageReady({ rank, video, state, initialVideo })
  return { rank, pan, clamp, manifestSources, initialVideo, accountId, ready }
}

export function useStageRuntime({
  file,
  zoom,
  preferRecovery,
  onRecoveryMime,
}: {
  file: Media
  zoom: number
  preferRecovery: boolean
  onRecoveryMime: (mimeType: string) => void
}) {
  const sources = useStageSources({ file, preferRecovery })
  const { video } = sources
  const access = useStageAccess({
    fileId: file.id,
    preferRecovery,
    requiredRecovery: preferRecovery ? file.presentation : undefined,
    onRecoveryMime,
    requireOriginal: isVideo({ file, preferRecovery }) || animationMime(file) !== undefined,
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
  return { ...sources, ...access, ...view }
}

export type StageRuntime = ReturnType<typeof useStageRuntime>
