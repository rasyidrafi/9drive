import { useMediaAttach } from '@videojs/react'
import { useLayoutEffect, useState, type RefObject } from 'react'
import type { AnimationPlayerState } from './animation-playback'

const msPerSecond = 1000

// DESIGN: Video.js accepts media capabilities independently of an HTMLVideoElement.
class AnimationMedia extends EventTarget {
  private player: AnimationPlayerState
  readonly src: string
  constructor(player: AnimationPlayerState, src: string) {
    super()
    this.src = src
    this.player = player
  }

  get currentSrc() { return this.src }
  load() { this.player.pause(); this.player.seekToTime(0) }
  get paused() { return !this.player.playing }
  get ended() { return !this.loop && this.currentTime >= this.duration }
  get duration() { return (this.player.clip?.durationMs ?? 0) / msPerSecond }
  get currentTime() { return this.player.timeMs / msPerSecond }
  set currentTime(value: number) { this.player.seekToTime(value * msPerSecond) }
  get playbackRate() { return this.player.rate }
  set playbackRate(value: number) { this.player.setRate(value) }
  get loop() { return this.player.loop }
  set loop(value: boolean) { this.player.setLoop(value) }
  get seeking() { return false }
  get readyState() { return HTMLMediaElement.HAVE_ENOUGH_DATA }
  get videoWidth() { return this.player.clip?.width ?? 0 }
  get videoHeight() { return this.player.clip?.height ?? 0 }
  play() { this.player.play(); return Promise.resolve() }
  pause() { this.player.pause() }

  update(player: AnimationPlayerState) {
    const previous = this.player
    this.player = player
    if (previous.playing !== player.playing) {
      this.dispatchEvent(new Event(player.playing ? 'play' : 'pause'))
      if (player.playing) this.dispatchEvent(new Event('playing'))
      else if (this.ended) this.dispatchEvent(new Event('ended'))
    }
    if (previous.timeMs !== player.timeMs) this.dispatchEvent(new Event('timeupdate'))
    if (previous.rate !== player.rate) this.dispatchEvent(new Event('ratechange'))
  }
}

export function AnimationSurface({ canvasRef, player, src }: {
  src: string
  canvasRef: RefObject<HTMLCanvasElement | null>
  player: AnimationPlayerState
}) {
  const attach = useMediaAttach()
  const [media] = useState(() => new AnimationMedia(player, src))
  useLayoutEffect(() => {
    attach?.(media)
    return () => attach?.(null)
  }, [attach, media])
  useLayoutEffect(() => media.update(player), [media, player])
  return <canvas ref={canvasRef} className="animation-canvas" aria-hidden="true" />
}
