import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react'
import type Hls from 'hls.js'
import { useTimedDetections } from './timed-detections'
import {
  hasText, maxCaptionBytes, positionKey, progressSaveIntervalMs, readInitialPosition, readVideoSettings,
  recoveryPositionToleranceSeconds, resumePosition, settingsKey, writeStorage,
  type Snapshot, type VideoPlayerProps,
} from './video-player-utils'

export function usePersistedSettings(accountId?: string) {
  const [settings, setSettings] = useState(() => readVideoSettings(accountId))
  const storedSettings = useRef(settings)
  useEffect(() => {
    if (storedSettings.current === settings) return
    storedSettings.current = settings
    if (hasText(accountId)) writeStorage(settingsKey(accountId), JSON.stringify(settings))
  }, [accountId, settings])
  return { settings, setSettings }
}

export function useCaptionTrack() {
  const [captions, setCaptions] = useState<string>()
  const [captionError, setCaptionError] = useState(false)
  const captionInput = useRef<HTMLInputElement>(null)
  useEffect(() => () => { if (captions !== undefined) URL.revokeObjectURL(captions) }, [captions])
  function selectCaption(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (file === undefined) return
    const valid = /\.vtt$/i.test(file.name) && file.size > 0 && file.size <= maxCaptionBytes
    setCaptionError(!valid)
    if (!valid) return
    const next = URL.createObjectURL(file.slice(0, file.size, 'text/vtt'))
    setCaptions(next)
  }
  return { captions, captionError, captionInput, selectCaption }
}

export function useAssetOrigin(asset: string | undefined, src: string) {
  const [origin, setOrigin] = useState({ asset, src })
  if (origin.asset !== asset) {
    setOrigin({ asset, src })
    return src
  }
  return origin.src
}

export function usePlayerRefs({ accountId, resumeKey, src, directUrl }: Pick<VideoPlayerProps, 'accountId' | 'resumeKey' | 'src' | 'directUrl'>) {
  const { seek } = useTimedDetections()
  const [initialPosition] = useState(() => seek && !seek.selected ? null : readInitialPosition(accountId, resumeKey))
  const hlsEngine = useRef<Hls>(null)
  const native = useRef<HTMLVideoElement>(null)
  const revisionRef = useRef(0)
  const mounted = useRef(true)
  const refreshInFlight = useRef(false)
  const recoveryAttempted = useRef(false)
  const lastWrite = useRef(0)
  const recoveryPosition = useRef(0)
  const lastProgress = useRef<{ time: number; duration: number } | null>(null)
  const pending = useRef<Snapshot | null>(initialPosition)
  const originalProp = useRef(src)
  const oldDirect = useRef<string | undefined>(directUrl)
  return {
    hlsEngine, native, revisionRef, mounted, refreshInFlight, recoveryAttempted, lastWrite, recoveryPosition,
    lastProgress, pending, originalProp, oldDirect,
  }
}
export type PlayerRefs = ReturnType<typeof usePlayerRefs>

export function usePlaybackProgress({ accountId, resumeKey }: Pick<VideoPlayerProps, 'accountId' | 'resumeKey'>, refs: PlayerRefs) {
  const { native, revisionRef, mounted, pending, lastProgress } = refs
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const snapshot = useCallback((): Snapshot | null => {
    const element = native.current
    if (!element || !Number.isFinite(element.currentTime)) return null
    return { time: element.currentTime, playing: !element.paused }
  }, [native])
  const saveProgress = useCallback((ended = false) => {
    if (!hasText(accountId) || !hasText(resumeKey) || pending.current) return
    const element = native.current
    const current = element ? { time: element.currentTime, duration: element.duration } : lastProgress.current
    if (!current) return
    const time = ended ? 0 : resumePosition(current.time, current.duration)
    writeStorage(positionKey(accountId, resumeKey), time ? String(time) : null)
  }, [accountId, resumeKey, native, pending, lastProgress])
  const advance = useCallback((preserve = true) => {
    if (preserve) pending.current = pending.current ?? snapshot()
    revisionRef.current += 1
    setRevision(previous => previous + 1)
    setError(previous => previous === '' ? previous : '')
  }, [pending, revisionRef, snapshot])
  useEffect(() => {
    mounted.current = true
    const pagehide = () => saveProgress()
    window.addEventListener('pagehide', pagehide)
    return () => { saveProgress(); mounted.current = false; window.removeEventListener('pagehide', pagehide) }
  }, [saveProgress, mounted])
  return { revision, error, setError, snapshot, saveProgress, advance }
}
export type PlaybackProgress = ReturnType<typeof usePlaybackProgress>

export function usePlaybackEvents(refs: PlayerRefs, progress: Pick<PlaybackProgress, 'revision' | 'saveProgress'>) {
  const { native, revisionRef, pending, lastWrite, lastProgress, recoveryAttempted, recoveryPosition } = refs
  const { revision, saveProgress } = progress
  function ready() {
    if (revision !== revisionRef.current) return
    const element = native.current
    const next = pending.current
    if (element && next) {
      const duration = element.duration
      const limit = Number.isFinite(duration) && duration > 0 ? duration : Infinity
      try { element.currentTime = Math.max(0, Math.min(next.time, limit)) } catch { /* WHY: A stream can be temporarily unseekable. */ }
      pending.current = null
      if (next.playing) void element.play().catch(() => undefined) // WHY: Autoplay policy leaves the controls usable.
    }
  }
  function progressChanged() {
    if (revision !== revisionRef.current || pending.current) return
    const element = native.current
    if (!element) return
    lastProgress.current = { time: element.currentTime, duration: element.duration }
    if (recoveryAttempted.current && Math.abs(element.currentTime - recoveryPosition.current) > recoveryPositionToleranceSeconds) {
      recoveryAttempted.current = false
    }
    if (Date.now() - lastWrite.current >= progressSaveIntervalMs) {
      lastWrite.current = Date.now()
      saveProgress()
    }
  }
  function paused() {
    progressChanged()
    if (revision === revisionRef.current) saveProgress()
  }
  return { ready, onProgress: progressChanged, paused }
}
