const MICROS_PER_SECOND = 1_000_000
const FULL_PERCENT = 100
const MAX_ETA_SECONDS = 604_800
const MAX_LINE = 1024

export type EncodeProgress = { progressPercent: number; etaSeconds?: number }

function measurements(duration: number, { elapsed, speed }: { elapsed: number; speed: number }): EncodeProgress | undefined {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= duration) return
  const progressPercent = Math.floor(elapsed / duration * FULL_PERCENT)
  const etaSeconds = Math.ceil((duration - elapsed) / speed)
  if (etaSeconds > 0 && etaSeconds <= MAX_ETA_SECONDS) return { progressPercent, etaSeconds }
  return { progressPercent }
}

// WHY: ffmpeg can split reports across pipe reads; never combine speed and time from different reports.
export function videoProgress(duration: number, report: (value: EncodeProgress | undefined) => void) {
  let pending = ''
  let elapsed = NaN
  let speed = NaN
  return (chunk: Buffer) => {
    const lines = (pending + chunk.toString('ascii')).split('\n')
    pending = (lines.pop() ?? '').slice(0, MAX_LINE)
    for (const line of lines) {
      const [key, value] = line.split('=')
      if (key === 'out_time_us') elapsed = Number(value) / MICROS_PER_SECOND
      if (key === 'speed') speed = Number(value.trim().replace(/x$/, ''))
      if (key !== 'progress') continue
      report(value === 'continue' ? measurements(duration, { elapsed, speed }) : undefined)
      elapsed = NaN
      speed = NaN
    }
  }
}
