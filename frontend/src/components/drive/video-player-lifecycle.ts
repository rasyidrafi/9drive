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
  shouldDisableDirectAfterRenew, type SourceKind, type VideoPlayerProps,
} from './video-player-utils'

function isCurrentRenewal({ mounted, generation, revision }: { mounted: boolean; generation: number; revision: number }) {
  return mounted && generation === revision
}

type RenewalInput = {
  onRefresh?: () => Promise<string>
  selection: SourceSelection
  assets: SourceAssets
  progress: PlaybackProgress
  refs: PlayerRefs
}

export function useRenewal({ onRefresh, selection, assets, progress, refs }: RenewalInput) {
  const { setBase, setNoDirect, liveDirect } = selection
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
      const fresh = await onRefresh()
      if (!isCurrentRenewal({ mounted: mounted.current, generation, revision: revisionRef.current })) return false
      if (!hasText(fresh)) throw new Error('Empty preview URL')
      advance()
      setBase(fresh)
      setNoDirect(shouldDisableDirectAfterRenew({ liveDirect, directOrigin: assets.directOrigin, fresh }))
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
  onRefresh?: () => Promise<string>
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
  onRefresh?: () => Promise<string>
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
  useSourceSync({ src: props.src, directUrl: props.directUrl, kind: sources.kind, selection, progress, refs })
  const renewal = useRenewal({ onRefresh: props.onRefresh, selection, assets, progress, refs })
  const failures = useFailureActions({
    onRefresh: props.onRefresh, progress, selection, refs, pinned: sources.pinned, refreshing: renewal.refreshing, renew: renewal.renew,
  })
  const sourceActions = useSourceActions({ isHls: sources.kind === 'hls', selection, progress, refs })
  const settingsActions = useSettingsActions({ progress, refs, setSettings: settings.setSettings })
  useRefreshTimer({ base: selection.base, onRefresh: props.onRefresh, showDrive: sources.showDrive, error: progress.error, renew: renewal.renew })
  usePinnedManifestPing({ base: selection.base, pinned: sources.pinned })
  return {
    props, settings, captions, refs, progress, events, selection, assets, sources, renewal, failures,
    sourceActions, settingsActions,
  }
}
export type VideoPlayerSession = ReturnType<typeof useVideoPlayerSession>
