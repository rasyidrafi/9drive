import type { EncodeProgress } from './video-progress.js'

const SECOND_MS = 1000
export type StageReport = { name: 'processing' | 'encoding' | 'hashing' | 'finishing' } |
  { name: 'download' | 'upload'; bytes: number; bytesPerSecond?: number }

export class StageReporter {
  latest?: EncodeProgress
  private stage: StageReport = { name: 'processing' }
  private sampledAt = 0
  private previous = 0

  begin(stage: StageReport) {
    this.latest = undefined
    this.stage = stage
    this.previous = 0
    this.sampledAt = performance.now()
  }

  transferred = (bytes: number) => {
    if ('bytes' in this.stage) this.stage.bytes = bytes
  }

  sample(): StageReport {
    if (!('bytes' in this.stage)) return this.stage
    const now = performance.now()
    const elapsed = now - this.sampledAt
    const delta = this.stage.bytes - this.previous
    this.previous = this.stage.bytes
    this.sampledAt = now
    const rate = elapsed >= SECOND_MS ? Math.floor(delta * SECOND_MS / elapsed) : 0
    return rate > 0 ? { ...this.stage, bytesPerSecond: rate } : { ...this.stage }
  }
}
