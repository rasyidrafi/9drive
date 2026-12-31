import { useEffect, useRef, useState } from 'react'
import type { PlayerRefs, PlaybackProgress } from './video-player-playback'
import { useAssetOrigin } from './video-player-playback'
import {
  googlePreviewUrl, hasText, resolveVideoAsset, selectSource, type SourceChoice, type SourceKind,
  type VideoPlayerProps, type Settings,
} from './video-player-utils'

export function useSourceSelection({ src, directUrl, directExpiresAt }: Pick<VideoPlayerProps, 'src' | 'directUrl' | 'directExpiresAt'>) {
  const [base, setBase] = useState(src)
  const [liveDirect, setLiveDirect] = useState(directUrl)
  const [liveDirectExpiresAt, setLiveDirectExpiresAt] = useState(directExpiresAt)
  const [choice, setChoice] = useState<SourceChoice>('preview')
  const [noDirect, setNoDirect] = useState(false)
  return {
    base, setBase, liveDirect, setLiveDirect, liveDirectExpiresAt, setLiveDirectExpiresAt,
    choice, setChoice, noDirect, setNoDirect,
  }
}
export type SourceSelection = ReturnType<typeof useSourceSelection>

type SourceAssetsInput = Pick<VideoPlayerProps, 'src' | 'hls' | 'remux' | 'poster' | 'storyboard' | 'driveUrl'> & { selection: SourceSelection }

export function useSourceAssets({ src, hls, remux, poster, storyboard, driveUrl, selection }: SourceAssetsInput) {
  const { base, liveDirect } = selection
  const hlsOrigin = useAssetOrigin(hls, src)
  const remuxOrigin = useAssetOrigin(remux, src)
  const directOrigin = useAssetOrigin(liveDirect, src)
  const posterOrigin = useAssetOrigin(poster, src)
  const storyboardOrigin = useAssetOrigin(storyboard, src)
  return {
    directOrigin, embed: googlePreviewUrl(driveUrl),
    hlsUrl: resolveVideoAsset({ asset: hls, originalSrc: hlsOrigin, currentSrc: base }),
    remuxUrl: resolveVideoAsset({ asset: remux, originalSrc: remuxOrigin, currentSrc: base }),
    directSource: resolveVideoAsset({ asset: liveDirect, originalSrc: directOrigin, currentSrc: base }),
    storyboardUrl: resolveVideoAsset({ asset: storyboard, originalSrc: storyboardOrigin, currentSrc: base }),
    posterUrl: resolveVideoAsset({ asset: poster, originalSrc: posterOrigin, currentSrc: base }),
  }
}
export type SourceAssets = ReturnType<typeof useSourceAssets>

type ResolvedSourcesInput = {
  selection: SourceSelection
  assets: SourceAssets
  safeOriginal: boolean
  manifestState?: VideoPlayerProps['manifestState']
}

export function useResolvedSources({ selection, assets, safeOriginal, manifestState }: ResolvedSourcesInput) {
  const { choice, noDirect, base } = selection
  const source = selectSource({
    choice, embed: assets.embed, hlsUrl: assets.hlsUrl, remuxUrl: assets.remuxUrl,
    directSource: assets.directSource, noDirect, safeOriginal, manifestState, base,
  })
  return { ...assets, ...source }
}

export type ResolvedSources = ReturnType<typeof useResolvedSources>

type SourceSyncInput = {
  src: string
  directUrl?: string
  directExpiresAt?: number
  kind: SourceKind
  selection: SourceSelection
  progress: PlaybackProgress
  refs: PlayerRefs
}

export function useSourceSync({ src, directUrl, directExpiresAt, kind, selection, progress, refs }: SourceSyncInput) {
  const { liveDirect, setBase, setLiveDirect, setLiveDirectExpiresAt, setNoDirect } = selection
  const { advance } = progress
  const { originalProp, oldDirect, recoveryAttempted } = refs
  const oldDirectExpiresAt = useRef(directExpiresAt)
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
    if (kind === 'direct' && liveDirect !== directUrl) advance()
    setLiveDirect(directUrl)
    setNoDirect(false)
  }, [directUrl, kind, advance, oldDirect, liveDirect, setLiveDirect, setNoDirect])
  useEffect(() => {
    if (oldDirectExpiresAt.current === directExpiresAt) return
    oldDirectExpiresAt.current = directExpiresAt
    setLiveDirectExpiresAt(directExpiresAt)
  }, [directExpiresAt, setLiveDirectExpiresAt])
}

type SettingsActionsInput = {
  progress: PlaybackProgress
  refs: PlayerRefs
  setSettings: (value: Settings | ((previous: Settings) => Settings)) => void
}

export function useSettingsActions({ progress, refs, setSettings }: SettingsActionsInput) {
  const { revision } = progress
  const { native, revisionRef } = refs
  function updateSettings() {
    if (revision !== revisionRef.current) return
    const element = native.current
    if (!element) return
    const { volume, muted, playbackRate: rate } = element
    setSettings(previous => previous.volume === volume && previous.muted === muted && previous.rate === rate
      ? previous : { volume, muted, rate })
  }
  return { updateSettings }
}

type SourceActionsInput = {
  isHls: boolean
  selection: SourceSelection
  progress: PlaybackProgress
  refs: PlayerRefs
}

export function useSourceActions({ isHls, selection, progress, refs }: SourceActionsInput) {
  const { choice, setChoice, setNoDirect, noDirect } = selection
  const { advance, error } = progress
  const { recoveryAttempted } = refs
  function choose(next: SourceChoice) {
    if (next === choice && !hasText(error) && !noDirect) return
    if (isHls && !hasText(error) && (next === '720' || next === 'preview')) {
      setChoice(next)
      return
    }
    advance()
    setChoice(next)
    setNoDirect(false)
    recoveryAttempted.current = false
  }
  return { choose }
}
