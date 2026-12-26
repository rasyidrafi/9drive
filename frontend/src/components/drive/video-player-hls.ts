import { useEffect, useEffectEvent, useState, type RefObject } from 'react'
import type Hls from 'hls.js'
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
  saveBandwidth: boolean
  onError: (code?: number) => void
  onQualities: () => void
}

type AttachOptions = {
  video: HTMLVideoElement
  hlsRef: RefObject<Hls | null>
  url: string
  saveBandwidth: boolean
  fail: (code: number) => void
  restore: () => void
  updateLevels: (engine: Hls) => void
}

function hasNativeHls(video: HTMLVideoElement): boolean {
  if (video.canPlayType('application/vnd.apple.mpegurl') === '') return false
  const hasMediaSource = typeof window.MediaSource !== 'undefined'
  return !hasMediaSource || /Apple/.test(navigator.vendor)
}

function engineLevels(engine: Hls): Quality[] {
  return engine.levels.map(({ width, height, bitrate }) => ({ width, height, bitrate }))
}

function attachHlsEngine({
  video,
  hlsRef,
  url,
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
        if (hasNativeHls(video)) video.src = url
        else fail(hlsNativeError)
        return
      }
      engine = new Hls({ enableWorker: true })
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
      engine.loadSource(url)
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
    if (hasNativeHls(video)) {
      video.src = url
      return
    }
    return attachHlsEngine({
      video,
      hlsRef,
      url,
      saveBandwidth,
      fail,
      restore,
      updateLevels: (engine) => {
        setLevels(engineLevels(engine))
        restore()
        setQuality(engine.manualLevel)
      },
    })
  }, [url, kind, nativeRef, hlsRef, saveBandwidth])
  return { levels, quality, setQuality }
}
