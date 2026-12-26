import { useEffect, useState } from 'react'
import type { PlayerRefs, PlaybackProgress } from './video-player-playback'
import { useAssetOrigin } from './video-player-playback'
import {
  googlePreviewUrl, hasText, resolveVideoAsset, selectSource, type Preference, type SourceChoice, type SourceKind,
  type VideoPlayerProps, type Settings,
} from './video-player-utils'

export function useSourceSelection({ src, directUrl }: Pick<VideoPlayerProps, 'src' | 'directUrl'>) {
  const [prepared, setPrepared] = useState<string>()
  const [base, setBase] = useState(src)
  const [liveDirect, setLiveDirect] = useState(directUrl)
  const [choice, setChoice] = useState<SourceChoice>('auto')
  const [noHls, setNoHls] = useState(false)
  const [noDirect, setNoDirect] = useState(false)
  return {
    prepared, setPrepared, base, setBase, liveDirect, setLiveDirect,
    choice, setChoice, noHls, setNoHls, noDirect, setNoDirect,
  }
}
export type SourceSelection = ReturnType<typeof useSourceSelection>

type SourceAssetsInput = Pick<VideoPlayerProps, 'src' | 'hls' | 'poster' | 'storyboard' | 'driveUrl'> & { selection: SourceSelection }

export function useSourceAssets({ src, hls, poster, storyboard, driveUrl, selection }: SourceAssetsInput) {
  const { prepared, base, liveDirect, noHls } = selection
  const resolvedHls = hls ?? prepared
  const hlsOrigin = useAssetOrigin(resolvedHls, hasText(prepared) ? base : src)
  const directOrigin = useAssetOrigin(liveDirect, src)
  const posterOrigin = useAssetOrigin(poster, src)
  const storyboardOrigin = useAssetOrigin(storyboard, src)
  return {
    resolvedHls, directOrigin, embed: googlePreviewUrl(driveUrl),
    hlsUrl: noHls ? undefined : resolveVideoAsset({ asset: resolvedHls, originalSrc: hlsOrigin, currentSrc: base }),
    directSource: resolveVideoAsset({ asset: liveDirect, originalSrc: directOrigin, currentSrc: base }),
    storyboardUrl: resolveVideoAsset({ asset: storyboard, originalSrc: storyboardOrigin, currentSrc: base }),
    posterUrl: resolveVideoAsset({ asset: poster, originalSrc: posterOrigin, currentSrc: base }),
  }
}
export type SourceAssets = ReturnType<typeof useSourceAssets>

type ResolvedSourcesInput = {
  selection: SourceSelection
  assets: SourceAssets
  preference: Preference
}

export function useResolvedSources({ selection, assets, preference }: ResolvedSourcesInput) {
  const { choice, noDirect, base } = selection
  const effective = choice === 'auto' ? preference : choice
  const source = selectSource({
    effective, embed: assets.embed, hlsUrl: assets.hlsUrl, directSource: assets.directSource, noDirect, base,
  })
  return {
    effective, hlsUrl: assets.hlsUrl, directSource: assets.directSource, storyboardUrl: assets.storyboardUrl,
    posterUrl: assets.posterUrl, embed: assets.embed, directOrigin: assets.directOrigin, ...source,
  }
}
export type ResolvedSources = ReturnType<typeof useResolvedSources>

type SourceSyncInput = {
  src: string
  directUrl?: string
  kind: SourceKind
  selection: SourceSelection
  progress: PlaybackProgress
  refs: PlayerRefs
}

export function useSourceSync({ src, directUrl, kind, selection, progress, refs }: SourceSyncInput) {
  const { setBase, setLiveDirect, setNoDirect } = selection
  const { advance } = progress
  const { originalProp, oldDirect, recoveryAttempted } = refs
  useEffect(() => {
    if (originalProp.current === src) return
    originalProp.current = src
    advance()
    setBase(src)
    setNoDirect(false)
    recoveryAttempted.current = false
  }, [src, advance, originalProp, recoveryAttempted, setBase, setNoDirect])
  useEffect(() => {
    if (oldDirect.current === directUrl) return
    oldDirect.current = directUrl
    if (kind === 'direct') advance()
    setLiveDirect(directUrl)
    setNoDirect(false)
  }, [directUrl, kind, advance, oldDirect, setLiveDirect, setNoDirect])
}

type SettingsActionsInput = {
  progress: PlaybackProgress
  selection: SourceSelection
  refs: PlayerRefs
  setSettings: (value: Settings | ((previous: Settings) => Settings)) => void
}

export function useSettingsActions({ progress, selection, refs, setSettings }: SettingsActionsInput) {
  const { revision } = progress
  const { advance } = progress
  const { native, revisionRef, pending, pendingQuality } = refs
  const { setChoice, setNoHls } = selection
  function updateSettings() {
    if (revision !== revisionRef.current) return
    const element = native.current
    if (!element) return
    const { volume, muted, playbackRate: rate } = element
    setSettings(previous => previous.volume === volume && previous.muted === muted && previous.rate === rate
      ? previous : { ...previous, volume, muted, rate })
  }
  function updatePreference(preference: Preference) {
    advance()
    if (preference === 'bandwidth') {
      if (pending.current) pending.current.quality = undefined
      pendingQuality.current = undefined
    }
    setChoice('auto')
    setNoHls(false)
    setSettings(previous => previous.preference === preference ? previous : { ...previous, preference })
  }
  return { updateSettings, updatePreference }
}

type SourceActionsInput = {
  selection: SourceSelection
  progress: PlaybackProgress
  refs: PlayerRefs
}

export function useSourceActions({ selection, progress, refs }: SourceActionsInput) {
  const { choice, setChoice, setNoHls, noHls, noDirect } = selection
  const { advance, error } = progress
  const { recoveryAttempted } = refs
  function choose(next: SourceChoice) {
    if (next === choice && !hasText(error) && !noHls && !noDirect) return
    advance()
    setChoice(next)
    setNoHls(false)
    recoveryAttempted.current = false
  }
  return { choose }
}
