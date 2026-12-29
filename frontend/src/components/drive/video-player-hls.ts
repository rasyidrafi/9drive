import { useEffect, useEffectEvent, useState, type RefObject } from 'react'
import type Hls from 'hls.js'
import type { PlaybackIndex } from '@/lib/video-index'
import { fragmentLoader } from './video-fragment-loader'
import { indexedPlaylists } from './video-playlist-index'
import { playlistLoader } from './video-playlist-loader'
import {
  bandwidthCapIndex,
  hlsFatalError,
  hlsNativeError,
  hlsNetworkError,
  type Quality,
  type SourceKind,
} from './video-player-utils'

type HlsPlaybackInput = {
  nativeRef: RefObject<HTMLVideoElement | null>
  hlsRef: RefObject<Hls | null>
  url: string
  kind: SourceKind
  playback?: PlaybackIndex
  saveBandwidth: boolean
  onError: (code?: number) => void
  onQualities: () => void
}

type AttachOptions = {
  video: HTMLVideoElement
  hlsRef: RefObject<Hls | null>
  url: string
  playback?: PlaybackIndex
  saveBandwidth: boolean
  fail: (code: number) => void
  restore: () => void
  updateLevels: (engine: Hls) => void
}

function engineLevels(engine: Hls): Quality[] {
  return engine.levels.map(({ width, height, bitrate }) => ({ width, height, bitrate }))
}

function attachHlsEngine({
  video,
  hlsRef,
  url,
  playback,
  saveBandwidth,
  fail,
  restore,
  updateLevels,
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
        pLoader: playlistLoader(loader, playlists),
        ...(playlists && playback && { fLoader: fragmentLoader(loader, { url: master, playback }) }),
      })
      hlsRef.current = engine
      engine.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!engine || disposed) return
        if (saveBandwidth) engine.autoLevelCapping = bandwidthCapIndex(engine.levels)
        updateLevels(engine)
        restore()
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
  saveBandwidth,
  onError,
  onQualities,
}: HlsPlaybackInput) {
  const [levels, setLevels] = useState<Quality[]>([])
  const [quality, setQuality] = useState(-1)
  const fail = useEffectEvent((code: number) => onError(code))
  const restore = useEffectEvent(() => onQualities())
  useEffect(() => {
    const video = nativeRef.current
    if (!video || kind !== 'hls') return
    return attachHlsEngine({
      video,
      hlsRef,
      url,
      playback,
      saveBandwidth,
      fail,
      restore,
      updateLevels: (engine) => {
        setLevels(engineLevels(engine))
        restore()
        setQuality(engine.manualLevel)
      },
    })
  }, [url, kind, nativeRef, hlsRef, saveBandwidth, playback])
  return { levels, quality, setQuality }
}
