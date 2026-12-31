import { useEffect, useEffectEvent, type RefObject } from 'react'
import type Hls from 'hls.js'
import type { HlsConfig } from 'hls.js'
import type { PlaybackIndex } from '@/lib/video-index'
import type { PlaybackTier } from '@/lib/video-quality'
import { fragmentLoader } from './video-fragment-loader'
import { indexedPlaylists } from './video-playlist-index'
import { playlistLoader } from './video-playlist-loader'
import { startupSegmentReader } from './video-segment-window'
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

// WHY: A slow, progressing segment must have longer than a speculative preload.
const indexedFragmentTimeoutMs = 24_000
const indexedFragmentRetries = 1

function indexedFragmentPolicy({ default: limits }: HlsConfig['fragLoadPolicy']): HlsConfig['fragLoadPolicy'] {
  return { default: {
    ...limits,
    maxLoadTimeMs: indexedFragmentTimeoutMs,
    timeoutRetry: limits.timeoutRetry && { ...limits.timeoutRetry, maxNumRetry: indexedFragmentRetries },
    errorRetry: limits.errorRetry && { ...limits.errorRetry, maxNumRetry: indexedFragmentRetries },
  } }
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
  const lifetime = new AbortController()
  const master = new URL(url, document.baseURI).href
  const playlists = indexedPlaylists(master, playback)
  const read = playlists && playback && startupSegmentReader(master, {
    playback, height: getTier(), position: startPosition(), signal: lifetime.signal,
  })
  let engine: Hls | undefined
  void import('hls.js')
    .then(({ default: Hls }) => {
      if (lifetime.signal.aborted) return
      if (!Hls.isSupported()) {
        lifetime.abort()
        fail(hlsNativeError)
        return
      }
      const loader = Hls.DefaultConfig.loader
      engine = new Hls({
        enableWorker: true,
        autoStartLoad: false,
        pLoader: playlistLoader(loader, playlists),
        ...(read && {
          fLoader: fragmentLoader(loader, read),
          fragLoadPolicy: indexedFragmentPolicy(Hls.DefaultConfig.fragLoadPolicy),
        }),
      })
      hlsRef.current = engine
      engine.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!engine || lifetime.signal.aborted) return
        const index = fixedLevelIndex(engine.levels, getTier())
        if (index < 0) { fail(hlsNativeError); return }
        engine.startLevel = index
        engine.loadLevel = index
        engine.startLoad(startPosition())
      })
      engine.on(Hls.Events.LEVEL_SWITCHED, () => {
        if (!lifetime.signal.aborted) video.dispatchEvent(new Event('quality-change'))
      })
      engine.on(Hls.Events.ERROR, (_event, data) => {
        if (!lifetime.signal.aborted && data.fatal)
          fail(data.type === Hls.ErrorTypes.NETWORK_ERROR ? hlsNetworkError : hlsFatalError)
      })
      engine.loadSource(playlists ? master : url)
      engine.attachMedia(video)
    })
    .catch(() => {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      fail(hlsNativeError)
    })
  return () => {
    lifetime.abort()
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
