/** Worker-local totals only. Never put a job, file name, token or URL here. */
type Class = 'video' | 'image'
type Totals = { rendered: number; sampled: number; single: number; failed: number; candidates: number; requests: number; bytes: number; ms: number }
const totals = new Map<Class, Totals>()

export function recordRender(kind: Class, frames: number, requests: number, bytes: number, ms: number, success: boolean) {
  const row = totals.get(kind) ?? { rendered: 0, sampled: 0, single: 0, failed: 0, candidates: 0, requests: 0, bytes: 0, ms: 0 }
  totals.set(kind, row)
  if (success) {
    row.rendered++
    if (frames > 1) row.sampled++
    else row.single++
  } else row.failed++
  row.candidates += frames
  row.requests += requests
  row.bytes += bytes
  row.ms += Math.round(ms)
}

export function flushRenderMetrics() {
  if (!totals.size) return
  console.info(JSON.stringify({ event: 'media.render', totals: Object.fromEntries(totals) }))
  totals.clear()
}
