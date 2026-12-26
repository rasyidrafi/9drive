import { useMediaAttach } from '@videojs/react'
import { useLayoutEffect, useState, type RefObject } from 'react'
import type { AnimationPlayerState } from './animation-playback'

const msPerSecond = 1000

// DESIGN: Video.js accepts media capabilities independently of an HTMLVideoElement.
class AnimationMedia extends EventTarget {
  private player: AnimationPlayerState
  constructor(player: AnimationPlayerState) {
    super()
    this.player = player
  }

  get src() { return this.player.src ?? '' }
  get currentSrc() { return this.src }
  load() { this.player.pause(); this.player.seekToTime(0) }
  get paused() { return !this.player.playing }
  get ended() { return this.player.clip?.complete === true && !this.loop && this.currentTime >= this.duration }
  get duration() { return (this.player.clip?.durationMs ?? 0) / msPerSecond }
  get currentTime() { return this.player.timeMs / msPerSecond }
  set currentTime(value: number) { this.player.seekToTime(value * msPerSecond) }
  get playbackRate() { return this.player.rate }
  set playbackRate(value: number) { this.player.setRate(value) }
  get loop() { return this.player.loop }
  set loop(value: boolean) { this.player.setLoop(value) }
  get seeking() { return false }
  get readyState() { return this.player.clip ? HTMLMediaElement.HAVE_ENOUGH_DATA : HTMLMediaElement.HAVE_NOTHING }
  get videoWidth() { return this.player.clip?.width ?? 0 }
  get videoHeight() { return this.player.clip?.height ?? 0 }
  play() { this.player.play(); return Promise.resolve() }
  pause() { this.player.pause() }

  private syncClip(previous: AnimationPlayerState) {
    if (!this.player.clip || this.player.clip === previous.clip) return
    if (previous.clip) {
      this.dispatchEvent(new Event('durationchange'))
      return
    }
    for (const event of ['durationchange', 'loadedmetadata', 'loadeddata', 'canplay']) this.dispatchEvent(new Event(event))
    if (this.player.playing) this.dispatchEvent(new Event('playing'))
  }

  update(player: AnimationPlayerState) {
    const previous = this.player
    this.player = player
    this.syncClip(previous)
    if (previous.playing !== player.playing) {
      this.dispatchEvent(new Event(player.playing ? 'play' : 'pause'))
      if (player.playing) this.dispatchEvent(new Event(player.clip ? 'playing' : 'waiting'))
      else if (this.ended) this.dispatchEvent(new Event('ended'))
    }
    if (previous.timeMs !== player.timeMs) this.dispatchEvent(new Event('timeupdate'))
    if (previous.rate !== player.rate) this.dispatchEvent(new Event('ratechange'))
  }
}

export function AnimationSurface({ canvasRef, player }: {
  canvasRef: RefObject<HTMLCanvasElement | null>
  player: AnimationPlayerState
}) {
  const attach = useMediaAttach()
  const [media] = useState(() => new AnimationMedia(player))
  useLayoutEffect(() => {
    attach?.(media)
    return () => attach?.(null)
  }, [attach, media])
  useLayoutEffect(() => media.update(player), [media, player])
  return <canvas ref={canvasRef} className="animation-canvas" aria-hidden="true" />
}
