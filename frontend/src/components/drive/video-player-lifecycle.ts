import { useEffect, useEffectEvent, useState } from 'react'
import { mediaManifestUrl } from '../../lib/media-manifest'
import {
  useCaptionTrack, usePersistedSettings, usePlaybackEvents, usePlaybackProgress, usePlayerRefs,
  type PlaybackProgress, type PlayerRefs,
} from './video-player-playback'
import {
  useResolvedSources, useSettingsActions, useSourceActions, useSourceAssets, useSourceSelection, useSourceSync,
  type SourceAssets, type SourceSelection,
} from './video-player-source'
import {
  capabilityRefreshDelayMs, hasText, hlsNativeError, hlsNetworkError, manifestPingIntervalMs, manifestPingTimeoutMs,
  normalizePreviewRefresh, previewUrlExpiresAt, shouldDisableDirectAfterRenew, type NormalizedPreviewRefresh,
  type SourceKind, type VideoPlayerProps,
} from './video-player-utils'

function isCurrentRenewal({ mounted, generation, revision }: { mounted: boolean; generation: number; revision: number }) {
  return mounted && generation === revision
}

type RenewalInput = {
  onRefresh?: VideoPlayerProps['onRefresh']
  selection: SourceSelection
  assets: SourceAssets
  progress: PlaybackProgress
  refs: PlayerRefs
}

function applyRefreshSelection({ selection, assets, fresh }: {
  selection: SourceSelection
  assets: SourceAssets
  fresh: NormalizedPreviewRefresh
}) {
  if (!fresh.structured) {
    selection.setNoDirect(shouldDisableDirectAfterRenew({
      liveDirect: selection.liveDirect, directOrigin: assets.directOrigin, fresh: fresh.url,
    }))
    return
  }
  selection.setLiveDirect(fresh.directUrl)
  selection.setLiveDirectExpiresAt(fresh.directExpiresAt)
  selection.setNoDirect(false)
}

export function useRenewal({ onRefresh, selection, assets, progress, refs }: RenewalInput) {
  const { setBase } = selection
  const { advance, snapshot, setError } = progress
  const { mounted, refreshInFlight, revisionRef, recoveryPosition } = refs
  const [refreshing, setRefreshing] = useState(false)
  async function renew() {
    if (onRefresh === undefined || refreshInFlight.current) return false
    const generation = revisionRef.current
    recoveryPosition.current = snapshot()?.time ?? 0
    refreshInFlight.current = true
    setRefreshing(true)
    try {
      const fresh = normalizePreviewRefresh(await onRefresh())
      if (!isCurrentRenewal({ mounted: mounted.current, generation, revision: revisionRef.current })) return false
      if (!hasText(fresh.url)) throw new Error('Empty preview URL')
      advance()
      setBase(fresh.url)
      applyRefreshSelection({ selection, assets, fresh })
      return true
    } catch {
      if (isCurrentRenewal({ mounted: mounted.current, generation, revision: revisionRef.current })) {
        setError('Could not renew access. Check your connection or access, then try again.')
      }
      return false
    } finally {
      refreshInFlight.current = false
      setRefreshing(false)
    }
  }
  return { refreshing, renew }
}

function mayHaveExpired(code: number | undefined, sourceKind: SourceKind) {
  // WHY: Browsers can report an expired preview as MEDIA_ERR_SRC_NOT_SUPPORTED before metadata loads.
  return code === hlsNetworkError || code === undefined || (sourceKind === 'proxy' && code === hlsNativeError)
}

type FailureInput = {
  pinned: boolean
  onRefresh?: VideoPlayerProps['onRefresh']
  progress: PlaybackProgress
  selection: SourceSelection
  refs: PlayerRefs
  refreshing: boolean
  renew: () => Promise<boolean>
}

export function useFailureActions({ onRefresh, progress, selection, refs, refreshing, renew, pinned }: FailureInput) {
  const { revision, advance, setError } = progress
  const { setNoDirect } = selection
  const { revisionRef, refreshInFlight, recoveryAttempted } = refs
  async function failed(code: number | undefined, sourceKind: SourceKind) {
    if (revision !== revisionRef.current || refreshInFlight.current) return
    if (sourceKind === 'direct' && !pinned) {
      advance()
      setNoDirect(true)
      return
    }
    if (onRefresh !== undefined && !recoveryAttempted.current && mayHaveExpired(code, sourceKind)) {
      recoveryAttempted.current = true
      await renew()
      return
    }
    setError('This video could not be played. Retry, choose another source, or download the original.')
  }
  async function retry() {
    if (refreshing) return
    recoveryAttempted.current = true
    if (onRefresh !== undefined) {
      await renew()
      return
    }
    advance()
    setNoDirect(false)
  }
  return { failed, retry }
}

type RefreshTimerInput = {
  base: string
  onRefresh?: VideoPlayerProps['onRefresh']
  showDrive: boolean
  error: string
  renew: () => Promise<boolean>
}

export function useRefreshTimer({ base, onRefresh, showDrive, error, renew }: RefreshTimerInput) {
  const refreshAccess = useEffectEvent(() => {
    if (!showDrive && !hasText(error)) void renew()
  })
  useEffect(() => {
    if (onRefresh === undefined) return
    const timer = setTimeout(refreshAccess, capabilityRefreshDelayMs)
    return () => clearTimeout(timer)
  }, [base, onRefresh])
}

const directRefreshMarginMs = 30_000
const directRefreshMinDelayMs = 1_000
const directRefreshLeadDivisor = 4

function directRefreshDelay(expiresAt: number, now: number) {
  const remaining = expiresAt - now
  if (!Number.isFinite(remaining) || remaining <= 0) return undefined
  const margin = Math.min(
    directRefreshMarginMs,
    Math.max(directRefreshMinDelayMs, remaining / directRefreshLeadDivisor),
  )
  return Math.max(directRefreshMinDelayMs, remaining - margin)
}

export function useDirectRefreshTimer({
  directUrl,
  directExpiresAt,
  kind,
  pinned,
  onRefresh,
  error,
  renew,
}: {
  directUrl?: string
  directExpiresAt?: number
  kind: SourceKind
  pinned: boolean
  onRefresh?: VideoPlayerProps['onRefresh']
  error: string
  renew: () => Promise<boolean>
}) {
  const expiresAt = directExpiresAt ?? previewUrlExpiresAt(directUrl)
  const refreshDirect = useEffectEvent(() => {
    if (!hasText(error)) void renew()
  })
  useEffect(() => {
    if (onRefresh === undefined || !hasText(directUrl) || kind !== 'direct' || pinned || hasText(error)) return
    if (expiresAt === undefined) return
    const delay = directRefreshDelay(expiresAt, Date.now())
    if (delay === undefined) return
    const timer = setTimeout(refreshDirect, delay)
    return () => clearTimeout(timer)
  }, [directUrl, expiresAt, kind, pinned, onRefresh, error])
}

export function usePinnedManifestPing({ base, pinned }: { base: string; pinned: boolean }) {
  const ping = useEffectEvent((signal: AbortSignal) => {
    void fetch(mediaManifestUrl(base), {
      method: 'HEAD', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(manifestPingTimeoutMs)]),
    }).catch(() => undefined)
  })
  useEffect(() => {
    if (!pinned) return
    const controller = new AbortController()
    const timer = setInterval(() => { ping(controller.signal) }, manifestPingIntervalMs)
    return () => { clearInterval(timer); controller.abort() }
  }, [base, pinned])
}

export function useVideoPlayerSession(props: VideoPlayerProps) {
  const settings = usePersistedSettings(props.accountId)
  const captions = useCaptionTrack()
  const refs = usePlayerRefs(props)
  const progress = usePlaybackProgress(props, refs)
  const events = usePlaybackEvents(refs, progress)
  const selection = useSourceSelection(props)
  const assets = useSourceAssets({
    src: props.src, hls: props.hls, remux: props.remux, poster: props.poster, storyboard: props.storyboard, driveUrl: props.driveUrl, selection,
  })
  const sources = useResolvedSources({ selection, assets, manifestState: props.manifestState, safeOriginal: props.manifestState === undefined || props.safeOriginal === true })
  useSourceSync({ src: props.src, directUrl: props.directUrl, directExpiresAt: props.directExpiresAt, kind: sources.kind, selection, progress, refs })
  const onRefresh = props.onRefreshAccess ?? props.onRefresh
  const renewal = useRenewal({ onRefresh, selection, assets, progress, refs })
  const failures = useFailureActions({
    onRefresh, progress, selection, refs, pinned: sources.pinned, refreshing: renewal.refreshing, renew: renewal.renew,
  })
  const sourceActions = useSourceActions({ isHls: sources.kind === 'hls', selection, progress, refs })
  const settingsActions = useSettingsActions({ progress, refs, setSettings: settings.setSettings })
  useRefreshTimer({ base: selection.base, onRefresh, showDrive: sources.showDrive, error: progress.error, renew: renewal.renew })
  useDirectRefreshTimer({
    directUrl: selection.liveDirect, directExpiresAt: selection.liveDirectExpiresAt, kind: sources.kind,
    pinned: sources.pinned, onRefresh, error: progress.error, renew: renewal.renew,
  })
  usePinnedManifestPing({ base: selection.base, pinned: sources.pinned })
  return {
    props, settings, captions, refs, progress, events, selection, assets, sources, renewal, failures,
    sourceActions, settingsActions,
  }
}
export type VideoPlayerSession = ReturnType<typeof useVideoPlayerSession>
