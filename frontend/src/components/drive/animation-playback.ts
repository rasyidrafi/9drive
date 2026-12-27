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
  onEnded: () => void
}

function useAnimationClock({ clip, durationMs, loop, rate, playing, onEnded }: AnimationPlaybackOptions) {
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
    if (!playing || !durationMs || waiting) return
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
  }, [bufferedMs, durationMs, loop, onEnded, playing, rate, seekToTime, waiting])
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
    const onProgress = (partial: AnimationClip) => {
      setClip(partial)
      if (partial.frames.length === 1) onAnimatedRef.current(true)
    }
    void loadAnimationClip({ src, mimeType, delaysMs, signal, onProgress }).then(loaded => {
      if (signal.aborted) {
        if (loaded) releaseAnimationFrames(loaded.frames)
        return
      }
      retained = loaded
      setClip(loaded)
      if (loaded) onReadyRef.current?.(loaded)
      else {
        setFailed(true)
        onAnimatedRef.current(false)
      }
    })
    return () => {
      controller.abort()
      if (retained) releaseAnimationFrames(retained.frames)
    }
  }, [delaysMs, mimeType, src])
  return { clip, failed }
}

export function useAnimationPlayer(options: AnimationClipOptions): AnimationPlayerState {
  const { src, delaysMs } = options
  const indexedMs = useMemo(() => animationDurationMs(delaysMs), [delaysMs])
  const { clip, failed } = useAnimationClip({ ...options, delaysMs: indexedMs ? delaysMs : undefined })
  const durationMs = indexedMs || (clip?.complete ? clip.decodedMs : 0)
  const [playing, setPlaying] = useState(false)
  const [rate, setRate] = useState(defaultRate)
  const [loop, setLoop] = useState(true)
  const stopAtEnd = useCallback(() => setPlaying(false), [])
  const { timeMs, seekToTime, waiting } = useAnimationClock({ clip, durationMs, loop, rate, playing, onEnded: stopAtEnd })
  const frame = clip === undefined ? undefined : animationFrameAt(clip, timeMs)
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
    failed,
    waiting,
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
