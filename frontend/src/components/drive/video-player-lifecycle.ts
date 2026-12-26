import { useEffect, useEffectEvent, useState } from 'react'
import { mediaManifestUrl, pollMediaManifest, type ManifestResult } from '../../lib/media-manifest'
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
  shouldDisableDirectAfterRenew, type Preference, type SourceChoice, type SourceKind, type VideoPlayerProps,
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
  onRefresh?: () => Promise<string>
  progress: PlaybackProgress
  selection: SourceSelection
  refs: PlayerRefs
  refreshing: boolean
  renew: () => Promise<boolean>
}

export function useFailureActions({ onRefresh, progress, selection, refs, refreshing, renew }: FailureInput) {
  const { revision, advance, setError } = progress
  const { setNoDirect, setNoHls } = selection
  const { revisionRef, refreshInFlight, recoveryAttempted } = refs
  async function failed(code: number | undefined, sourceKind: SourceKind) {
    if (revision !== revisionRef.current || refreshInFlight.current) return
    if (sourceKind === 'direct') {
      advance()
      setNoDirect(true)
      return
    }
    if (onRefresh !== undefined && !recoveryAttempted.current && mayHaveExpired(code, sourceKind)) {
      recoveryAttempted.current = true
      await renew()
      return
    }
    if (sourceKind === 'hls') {
      advance()
      setNoHls(true)
      setNoDirect(true)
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
    setNoHls(false)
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

type ManifestStep = { kind: 'pending' } | { kind: 'hls'; url: string } | { kind: 'remux'; url: string } | { kind: 'ignore' }

function classifyManifest(result: ManifestResult, directSource: string | undefined): ManifestStep {
  if (result.state === 'pending') return { kind: 'pending' }
  if (result.state !== 'ready') return { kind: 'ignore' }
  if (hasText(result.hls)) return { kind: 'hls', url: result.hls }
  if (hasText(result.remux) && result.remux !== directSource) return { kind: 'remux', url: result.remux }
  return { kind: 'ignore' }
}

function shouldPollManifest(options: {
  error: string
  showDrive: boolean
  resolvedHls?: string
  choice: SourceChoice
  effective: Preference | SourceChoice
}): boolean {
  if (!hasText(options.error) || options.showDrive || hasText(options.resolvedHls)) return false
  return options.choice === 'auto' && options.effective !== 'original'
}

type ManifestPollingInput = {
  base: string
  error: string
  resolvedHls?: string
  choice: SourceChoice
  effective: Preference | SourceChoice
  showDrive: boolean
  directSource?: string
  progress: PlaybackProgress
  selection: SourceSelection
}

export function useManifestPolling({ base, error, resolvedHls, choice, effective, showDrive, directSource, progress, selection }: ManifestPollingInput) {
  const [processing, setProcessing] = useState(false)
  const { advance } = progress
  const { setPrepared, setLiveDirect, setNoDirect } = selection
  useEffect(() => {
    if (!shouldPollManifest({ error, showDrive, resolvedHls, choice, effective })) return
    const controller = new AbortController()
    void pollMediaManifest({
      previewUrl: base,
      signal: controller.signal,
      attempts: 8,
      onUpdate: result => {
        if (controller.signal.aborted) return
        const step = classifyManifest(result, directSource)
        if (step.kind === 'pending') { setProcessing(true); return }
        if (step.kind === 'hls') setPrepared(step.url)
        else if (step.kind === 'remux') { setLiveDirect(step.url); setNoDirect(false) }
        else return
        advance()
      },
    }).finally(() => { if (!controller.signal.aborted) setProcessing(false) })
    return () => { controller.abort(); setProcessing(false) }
  }, [base, error, resolvedHls, choice, effective, showDrive, directSource, advance, setPrepared, setLiveDirect, setNoDirect])
  return { processing }
}

export function useVideoPlayerSession(props: VideoPlayerProps) {
  const settings = usePersistedSettings(props.accountId)
  const captions = useCaptionTrack()
  const refs = usePlayerRefs(props)
  const progress = usePlaybackProgress(props, refs)
  const events = usePlaybackEvents(refs, progress)
  const selection = useSourceSelection(props)
  const assets = useSourceAssets({
    src: props.src, hls: props.hls, poster: props.poster, storyboard: props.storyboard, driveUrl: props.driveUrl, selection,
  })
  const sources = useResolvedSources({ selection, assets, preference: settings.settings.preference })
  useSourceSync({ src: props.src, directUrl: props.directUrl, kind: sources.kind, selection, progress, refs })
  const renewal = useRenewal({ onRefresh: props.onRefresh, selection, assets, progress, refs })
  const failures = useFailureActions({
    onRefresh: props.onRefresh, progress, selection, refs, refreshing: renewal.refreshing, renew: renewal.renew,
  })
  const sourceActions = useSourceActions({ selection, progress, refs })
  const settingsActions = useSettingsActions({ progress, selection, refs, setSettings: settings.setSettings })
  useRefreshTimer({ base: selection.base, onRefresh: props.onRefresh, showDrive: sources.showDrive, error: progress.error, renew: renewal.renew })
  usePinnedManifestPing({ base: selection.base, pinned: sources.pinned })
  const { processing } = useManifestPolling({
    base: selection.base, error: progress.error, resolvedHls: assets.resolvedHls, choice: selection.choice,
    effective: sources.effective, showDrive: sources.showDrive, directSource: sources.directSource, progress, selection,
  })
  return {
    props, settings, captions, refs, progress, events, selection, assets, sources, renewal, failures,
    sourceActions, settingsActions, processing,
  }
}
export type VideoPlayerSession = ReturnType<typeof useVideoPlayerSession>
