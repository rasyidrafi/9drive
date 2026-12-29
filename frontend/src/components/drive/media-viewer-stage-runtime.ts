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
  if (state.previewReady && !needsRepair(state.access?.recovery)) return layerRanks.medium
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

function needsRepair(presentation: Media['presentation']) {
  return presentation !== undefined && presentation.outcome !== 'NORMAL'
}

function useStageSources({ file, preferRecovery, checking }: { file: Media; preferRecovery: boolean; checking: boolean }) {
  const refs = useStageRefs()
  const state = useStageMediaState()
  const recovery = preferRecovery ? state.access?.recovery ?? file.presentation : undefined
  const paths = useStagePaths(file, recovery)
  const video = isVideo({ file, preferRecovery, recoveredMime: state.access?.recovery?.mimeType })
  const restricted = needsRepair(recovery)
  const invalidate = useStageInvalidation({ refs, state })
  useThumbnailLease({
    thumbnail: paths.thumbnail,
    invalidated: state.invalidated || (recovery !== undefined && recovery.mimeType !== file.mimeType),
    invalidate,
    state,
  })
  useMediumLease({
    medium: paths.medium,
    video,
    invalidated: state.invalidated || restricted || checking,
    mediumFailed: state.mediumFailed,
    invalidate,
    state,
  })
  return { paths, refs, state, invalidate, video, restricted }
}

function previewManifestInput(video: boolean, access: StageMediaState['access']) {
  if (!video || !access) return
  return access.recovery ? access.posterPreviewUrl : access.url
}

function recoveryVideoPoster(access: NonNullable<StageMediaState['access']>, manifest: Partial<MediaManifest> | { state: 'loading' | 'unavailable' }) {
  // WHY: A NORMAL poster can be reused, while playback and downloads stay on the selected presentation.
  if (access.recovery?.outcome !== 'NORMAL' || access.posterPreviewUrl === undefined || !('poster' in manifest)) return { state: 'original' as const }
  return { state: 'original' as const, poster: manifest.poster, posterGrant: manifest.posterGrant }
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
  const manifest = state.access?.recovery ? recoveryVideoPoster(state.access, loadedManifest) : loadedManifest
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
  checking,
}: {
  file: Media
  checking: boolean
  zoom: number
  preferRecovery: boolean
  onRecoveryMime: (mimeType: string) => void
}) {
  const sources = useStageSources({ file, preferRecovery, checking })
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
