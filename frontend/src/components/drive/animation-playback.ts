import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  animationDurationMs,
  animationFrameAt,
  animationFrameStart,
  loadAnimationClip,
  releaseAnimationFrames,
  type AnimationClip,
  type AnimationFrame,
} from './animation-decode'

export type AnimationPlayerState = {
  src?: string
  durationMs: number
  clip: AnimationClip | undefined
  frame: AnimationFrame | undefined
  failed: boolean
  waiting: boolean
  frameStartMs: number
  timeMs: number
  playing: boolean
  rate: number
  loop: boolean
  play: () => void
  pause: () => void
  step: (direction: -1 | 1) => void
  seekToFrame: (frame: number) => void
  seekToTime: (timeMs: number) => void
  setRate: (rate: number) => void
  setLoop: (loop: boolean) => void
}

const defaultRate = 1
type AnimationPlaybackOptions = {
  durationMs: number
  clip: AnimationClip | undefined
  loop: boolean
  rate: number
  playing: boolean
  blocked: boolean
  onEnded: () => void
}

function useAnimationClock({ clip, durationMs, loop, rate, playing, blocked, onEnded }: AnimationPlaybackOptions) {
  const [timeMs, setTimeMs] = useState(0)
  const position = useRef(0)
  const seekToTime = useCallback((nextMs: number) => {
    if (!Number.isFinite(nextMs)) return
    position.current = Math.max(0, Math.min(nextMs, durationMs))
    setTimeMs(position.current)
  }, [durationMs])
  const bufferedMs = clip?.decodedMs ?? 0
  const waiting = bufferedMs <= timeMs && bufferedMs < durationMs
  useEffect(() => {
    if (!playing || !durationMs || waiting || blocked) return
    let previous = performance.now()
    let frame: number
    const tick = (now: number) => {
      const elapsed = position.current + Math.max(0, now - previous) * rate
      previous = now
      if (elapsed >= bufferedMs && bufferedMs < durationMs) {
        seekToTime(Math.max(position.current, bufferedMs))
        return
      }
      if (!loop && elapsed >= durationMs) {
        seekToTime(durationMs)
        onEnded()
        return
      }
      seekToTime(elapsed % durationMs)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [blocked, bufferedMs, durationMs, loop, onEnded, playing, rate, seekToTime, waiting])
  return { timeMs, seekToTime, waiting }
}

type AnimationClipOptions = { src?: string; delaysMs?: number[]; mimeType: string; onAnimated: (animated: boolean) => void; onReady?: (clip: AnimationClip) => void }

function useAnimationClip({ src, mimeType, delaysMs, onAnimated, onReady }: AnimationClipOptions) {
  const [clip, setClip] = useState<AnimationClip>()
  const [failed, setFailed] = useState(false)
  const onReadyRef = useRef(onReady)
  useEffect(() => { onReadyRef.current = onReady }, [onReady])
  const onAnimatedRef = useRef(onAnimated)
  useEffect(() => { onAnimatedRef.current = onAnimated }, [onAnimated])
  useEffect(() => {
    if (src === undefined) return
    const controller = new AbortController()
    const { signal } = controller
    let retained: AnimationClip | undefined
    let announced = false
    const onProgress = (partial: AnimationClip) => {
      setClip(partial)
      if (!announced && partial.frames.length > 0) { announced = true; onAnimatedRef.current(true) }
    }
    void loadAnimationClip({ src, mimeType, delaysMs, signal, onProgress }).then(loaded => {
      if (signal.aborted) {
        if (loaded) { releaseAnimationFrames(loaded.frames); loaded.close?.() }
        return
      }
      retained = loaded
      setClip(loaded)
      if (loaded) {
        if (!announced) onAnimatedRef.current(true)
        onReadyRef.current?.(loaded)
      }
      else {
        setFailed(true)
        onAnimatedRef.current(false)
      }
    })
    return () => {
      controller.abort()
      if (retained) { releaseAnimationFrames(retained.frames); retained.close?.() }
    }
  }, [delaysMs, mimeType, src])
  return { clip, failed }
}

function useDecodedFrame(clip: AnimationClip | undefined, frame: AnimationFrame | undefined) {
  const [decoded, setDecoded] = useState<AnimationFrame>()
  const [failed, setFailed] = useState(false)
  const worker = useRef<{ request: (frame: AnimationFrame) => void } | undefined>(undefined)
  useEffect(() => {
    if (!clip?.decodeFrame) return
    const state: { active: boolean; desired?: AnimationFrame; busy: boolean } = { active: true, busy: false }
    const isActive = () => state.active
    const nextTarget = () => state.desired
    let source: VideoFrame | undefined
    const decode = clip.decodeFrame
    const run = async () => {
      if (state.busy || !state.active) return
      state.busy = true
      let target = nextTarget()
      while (isActive() && target !== undefined) {
        state.desired = undefined
        try {
          const image = await decode(target.index)
          if (!isActive() || nextTarget() !== undefined) image.close()
          else {
            source?.close()
            source = image
            setDecoded({ ...target, source: image })
          }
        } catch {
          if (isActive()) setFailed(true)
          break
        }
        target = nextTarget()
      }
      state.busy = false
    }
    worker.current = { request: target => { state.desired = target; void run() } }
    setFailed(false)
    setDecoded(undefined)
    return () => { state.active = false; worker.current = undefined; source?.close() }
  }, [clip])
  useEffect(() => {
    if (clip?.decodeFrame && frame) worker.current?.request(frame)
  }, [clip, frame])
  if (!clip?.decodeFrame) return { frame, waiting: false, failed: false }
  return { frame: decoded, waiting: decoded?.index !== frame?.index, failed }
}

function useDecodeStatus(onAnimated: (animated: boolean) => void) {
  const [waiting, setWaiting] = useState(false)
  const report = useCallback((failed: boolean) => { if (failed) onAnimated(false) }, [onAnimated])
  return { waiting, setWaiting, report }
}

function useReportDecodeStatus(status: ReturnType<typeof useDecodeStatus>, decoded: ReturnType<typeof useDecodedFrame>) {
  const { setWaiting, report } = status
  const { waiting, failed } = decoded
  useEffect(() => { setWaiting(waiting) }, [waiting, setWaiting])
  useEffect(() => { report(failed) }, [failed, report])
}

export function useAnimationPlayer(options: AnimationClipOptions): AnimationPlayerState {
  const { src, delaysMs, onAnimated } = options
  const indexedMs = useMemo(() => animationDurationMs(delaysMs), [delaysMs])
  const { clip, failed } = useAnimationClip({ ...options, delaysMs: indexedMs ? delaysMs : undefined })
  const durationMs = clip?.complete ? clip.decodedMs : indexedMs
  const [playing, setPlaying] = useState(false)
  const [rate, setRate] = useState(defaultRate)
  const [loop, setLoop] = useState(true)
  const decodeStatus = useDecodeStatus(onAnimated)
  const stopAtEnd = useCallback(() => setPlaying(false), [])
  const { timeMs, seekToTime, waiting } = useAnimationClock({ clip, durationMs, loop, rate, playing, blocked: decodeStatus.waiting, onEnded: stopAtEnd })
  const decoded = useDecodedFrame(clip, clip === undefined ? undefined : animationFrameAt(clip, timeMs))
  const frame = decoded.frame
  useReportDecodeStatus(decodeStatus, decoded)
  const seekToFrame = useCallback(
    (position: number) => {
      if (clip === undefined) return
      const target = animationFrameStart(clip, position)
      if (target !== undefined) seekToTime(target)
    },
    [clip, seekToTime],
  )
  const step = useCallback(
    (direction: -1 | 1) => {
      if (clip === undefined || frame === undefined) return
      setPlaying(false)
      seekToFrame(Math.max(0, Math.min(clip.frames.length - 1, frame.index + direction)))
    },
    [clip, frame, seekToFrame],
  )
  const play = useCallback(() => {
    if (durationMs > 0 && !playing && timeMs >= durationMs) seekToTime(0)
    setPlaying(true)
  }, [durationMs, playing, seekToTime, timeMs])
  const changeRate = useCallback((next: number) => {
    if (Number.isFinite(next) && next > 0) setRate(next)
  }, [])
  const changeLoop = useCallback((next: boolean) => setLoop(next), [])
  const pause = useCallback(() => setPlaying(false), [])
  return {
    src,
    clip,
    durationMs,
    frame,
    failed: failed || decoded.failed,
    waiting: waiting || decoded.waiting,
    frameStartMs: frame?.startMs ?? 0,
    timeMs,
    playing,
    rate,
    loop,
    play,
    pause,
    step,
    seekToFrame,
    seekToTime,
    setRate: changeRate,
    setLoop: changeLoop,
  }
}
