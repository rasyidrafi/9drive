import { useCallback, useEffect, useRef, useState } from 'react'
import {
  animationFrameAt,
  animationFrameStart,
  loadAnimationClip,
  releaseAnimationFrames,
  type AnimationClip,
} from './animation-decode'

export type AnimationPlayerState = {
  clip: AnimationClip | undefined
  frameIndex: number
  frameStartMs: number
  timeMs: number
  playing: boolean
  rate: number
  loop: boolean
  toggle: () => void
  pause: () => void
  step: (direction: -1 | 1) => void
  seekToFrame: (frame: number) => void
  seekToTime: (timeMs: number) => void
  setRate: (rate: number) => void
  setLoop: (loop: boolean) => void
}

const defaultRate = 1
const rateQuarter = 0.25
const doubleRate = 1 + 1
const rateHalf = rateQuarter + rateQuarter
const rateThreeQuarters = rateHalf + rateQuarter
const rateFiveQuarters = rateHalf + rateHalf + rateQuarter
const rateThreeHalves = rateHalf + rateHalf + rateHalf
const animationRates = [rateQuarter, rateHalf, rateThreeQuarters, 1, rateFiveQuarters, rateThreeHalves, doubleRate] as const

export function animationPlaybackRates(rate: number): number[] {
  return [...new Set<number>([...animationRates, rate])].sort((left, right) => left - right)
}

type AnimationPlaybackOptions = {
  clip: AnimationClip | undefined
  loop: boolean
  rate: number
  playing: boolean
  onEnded: () => void
}

function useAnimationClock({ clip, loop, rate, playing, onEnded }: AnimationPlaybackOptions) {
  const [timeMs, setTimeMs] = useState(0)
  const anchor = useRef({ startedAt: 0, offsetMs: 0 })
  const seekToTime = useCallback(
    (nextMs: number) => {
      if (clip === undefined) return
      const clamped = Math.max(0, Math.min(nextMs, clip.durationMs))
      anchor.current = { startedAt: performance.now(), offsetMs: clamped }
      setTimeMs(clamped)
    },
    [clip],
  )
  useEffect(() => {
    if (clip === undefined || !playing) return
    anchor.current = { startedAt: performance.now(), offsetMs: anchor.current.offsetMs }
    let frame: number | undefined
    const tick = () => {
      const elapsed = anchor.current.offsetMs + (performance.now() - anchor.current.startedAt) * rate
      if (!loop && elapsed >= clip.durationMs) {
        anchor.current = { startedAt: performance.now(), offsetMs: clip.durationMs }
        setTimeMs(clip.durationMs)
        onEnded()
        return
      }
      setTimeMs(loop ? elapsed % clip.durationMs : elapsed)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      anchor.current = {
        startedAt: performance.now(),
        offsetMs: loop
          ? (anchor.current.offsetMs + (performance.now() - anchor.current.startedAt) * rate) % clip.durationMs
          : Math.min(clip.durationMs, anchor.current.offsetMs + (performance.now() - anchor.current.startedAt) * rate),
      }
    }
  }, [clip, loop, onEnded, playing, rate])
  return { timeMs, seekToTime }
}

type AnimationClipOptions = { src: string; mimeType: string; onAnimated: (animated: boolean) => void }

function useAnimationClip({ src, mimeType, onAnimated }: AnimationClipOptions) {
  const [clip, setClip] = useState<AnimationClip | undefined>(undefined)
  const onAnimatedRef = useRef(onAnimated)
  useEffect(() => { onAnimatedRef.current = onAnimated }, [onAnimated])
  useEffect(() => {
    const controller = new AbortController()
    let active = true
    setClip(undefined)
    onAnimatedRef.current(false)
    void loadAnimationClip({ src, mimeType, signal: controller.signal }).then((loaded) => {
      if (!active || controller.signal.aborted) {
        if (loaded) releaseAnimationFrames(loaded.frames)
        return
      }
      if (loaded === undefined) {
        onAnimatedRef.current(false)
        return
      }
      setClip(loaded)
      onAnimatedRef.current(true)
    })
    return () => {
      active = false
      controller.abort()
    }
  }, [mimeType, src])
  useEffect(
    () => () => {
      if (clip !== undefined) releaseAnimationFrames(clip.frames)
    },
    [clip],
  )
  return clip
}

export function useAnimationPlayer({ src, mimeType, onAnimated }: AnimationClipOptions): AnimationPlayerState {
  const clip = useAnimationClip({ src, mimeType, onAnimated })
  const [playing, setPlaying] = useState(false)
  const [rate, setRate] = useState(defaultRate)
  const [loop, setLoop] = useState(true)
  const stopAtEnd = useCallback(() => setPlaying(false), [])
  const { timeMs, seekToTime } = useAnimationClock({ clip, loop, rate, playing, onEnded: stopAtEnd })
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
  const toggle = useCallback(() => {
    if (clip === undefined) return
    if (!playing && timeMs >= clip.durationMs) seekToTime(0)
    setPlaying((value) => !value)
  }, [clip, playing, seekToTime, timeMs])
  const changeRate = useCallback((next: number) => {
    if (Number.isFinite(next) && next > 0) setRate(next)
  }, [])
  const changeLoop = useCallback((next: boolean) => setLoop(next), [])
  const pause = useCallback(() => setPlaying(false), [])
  return {
    clip,
    frameIndex: frame?.index ?? 0,
    frameStartMs: frame?.startMs ?? 0,
    timeMs,
    playing,
    rate,
    loop,
    toggle,
    pause,
    step,
    seekToFrame,
    seekToTime,
    setRate: changeRate,
    setLoop: changeLoop,
  }
}
