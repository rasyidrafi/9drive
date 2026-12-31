import { useEffect, useEffectEvent, type RefObject } from 'react'
import type Hls from 'hls.js'
import type { PlaybackIndex } from '@/lib/video-index'
import type { PlaybackTier } from '@/lib/video-quality'
import { fragmentLoader } from './video-fragment-loader'
import { indexedPlaylists } from './video-playlist-index'
import { playlistLoader } from './video-playlist-loader'
import {
  fixedLevelIndex,
  hlsFatalError,
  hlsNativeError,
  hlsNetworkError,
  type SourceKind,
} from './video-player-utils'

type HlsPlaybackInput = {
  nativeRef: RefObject<HTMLVideoElement | null>
  hlsRef: RefObject<Hls | null>
  url: string
  kind: SourceKind
  playback?: PlaybackIndex
  tier: PlaybackTier
  onError: (code?: number) => void
  startPosition: () => number
}

type AttachOptions = {
  video: HTMLVideoElement
  hlsRef: RefObject<Hls | null>
  url: string
  playback?: PlaybackIndex
  getTier: () => PlaybackTier
  startPosition: () => number
  fail: (code: number) => void
}

function attachHlsEngine({
  video,
  hlsRef,
  url,
  playback,
  getTier,
  startPosition,
  fail,
}: AttachOptions): () => void {
  let disposed = false
  let engine: Hls | undefined
  void import('hls.js')
    .then(({ default: Hls }) => {
      if (disposed) return
      if (!Hls.isSupported()) {
        fail(hlsNativeError)
        return
      }
      const master = new URL(url, document.baseURI).href
      const playlists = indexedPlaylists(master, playback)
      const loader = Hls.DefaultConfig.loader
      engine = new Hls({
        enableWorker: true,
        autoStartLoad: false,
        pLoader: playlistLoader(loader, playlists),
        ...(playlists && playback && { fLoader: fragmentLoader(loader, { url: master, playback }) }),
      })
      hlsRef.current = engine
      engine.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!engine || disposed) return
        const index = fixedLevelIndex(engine.levels, getTier())
        if (index < 0) { fail(hlsNativeError); return }
        engine.startLevel = index
        engine.loadLevel = index
        engine.startLoad(startPosition())
      })
      engine.on(Hls.Events.LEVEL_SWITCHED, () => {
        if (!disposed) video.dispatchEvent(new Event('quality-change'))
      })
      engine.on(Hls.Events.ERROR, (_event, data) => {
        if (!disposed && data.fatal)
          fail(data.type === Hls.ErrorTypes.NETWORK_ERROR ? hlsNetworkError : hlsFatalError)
      })
      engine.loadSource(playlists ? master : url)
      engine.attachMedia(video)
    })
    .catch(() => {
      if (!disposed) fail(hlsNativeError)
    })
  return () => {
    disposed = true
    if (hlsRef.current === engine) hlsRef.current = null
    engine?.destroy()
  }
}

export function useHlsPlayback({
  nativeRef,
  hlsRef,
  url,
  kind,
  playback,
  tier,
  onError,
  startPosition,
}: HlsPlaybackInput) {
  const getTier = useEffectEvent(() => tier)
  const getStartPosition = useEffectEvent(() => startPosition())
  const fail = useEffectEvent((code: number) => onError(code))
  useEffect(() => {
    const video = nativeRef.current
    if (!video || kind !== 'hls') return
    return attachHlsEngine({ video, hlsRef, url, playback, getTier, startPosition: getStartPosition, fail })
  }, [url, kind, nativeRef, hlsRef, playback])
  useEffect(() => {
    if (kind !== 'hls') return
    const engine = hlsRef.current
    if (engine === null || engine.levels.length === 0) return
    const index = fixedLevelIndex(engine.levels, tier)
    if (index < 0) fail(hlsNativeError)
    // WHY: A fully buffered short clip may never request another fragment.
    else if (engine.manualLevel !== index) engine.currentLevel = index
  }, [kind, tier, hlsRef])
}
