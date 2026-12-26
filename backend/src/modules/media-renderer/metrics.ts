// WHY: Worker-local aggregates must not include job identities, file names, tokens or URLs.
type Class = 'video' | 'image'
type RenderMetrics = { frames: number; requests: number; bytes: number; ms: number; success: boolean }
type Totals = { rendered: number; sampled: number; single: number; failed: number; candidates: number; requests: number; bytes: number; ms: number }
const totals = new Map<Class, Totals>()

export function recordRender(kind: Class, { frames, requests, bytes, ms, success }: RenderMetrics) {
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
  process.stdout.write(`${JSON.stringify({ event: 'media.render', totals: Object.fromEntries(totals) })}\n`)
  totals.clear()
}
