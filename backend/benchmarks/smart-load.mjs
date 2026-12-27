// From /app in an isolated worker image: bun benchmarks/smart-load.mjs
// Never run against a provider or DB.
// See the deployment report for reproducible commands and coverage limits.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { renderThumbnail } from '../src/modules/media-renderer/renderer.ts'

const attempts = Number(process.argv[2] ?? 100)
const minimumSeconds = Number(process.argv[3] ?? 0)
assert.ok(Number.isInteger(attempts) && attempts > 0 && Number.isFinite(minimumSeconds) && minimumSeconds >= 0)
const width = 320, height = 180, pages = 10
const raw = Buffer.alloc(width * height * pages * 4)
for (let i = 0; i < raw.length; i += 4) {
  const frame = Math.floor(i / (4 * width * height))
  const x = (i / 4) % width
  const y = Math.floor(i / 4 / width) % height
  if (frame > 1) {
    raw[i] = (x + frame * 8) % 256
    raw[i + 1] = (y + 50) % 256
    raw[i + 2] = 128
  }
  raw[i + 3] = 255
}
const images = sharp(raw, { raw: { width, height: height * pages, pageHeight: height, channels: 4 } })
const delays = Array(pages).fill(200)
const gif = await images.clone().gif({ delay: delays }).toBuffer()
const webp = await images.clone().webp({ delay: delays }).toBuffer()
const jpg = await sharp(raw.subarray(-width * height * 4), { raw: { width, height, channels: 4 } }).jpeg().toBuffer()
const video = execFileSync('ffmpeg', ['-loglevel','error','-f','lavfi','-i','testsrc2=s=480x270:r=12:d=8,drawbox=color=black:t=fill:enable=lt(t\\,3)',
  '-threads','1','-c:v','libvpx','-deadline','realtime','-cpu-used','8','-g','12','-b:v','256k','-f','webm','pipe:1'], { maxBuffer: 8 * 1024 * 1024 })
const sources = [['image/jpeg', jpg], ['image/gif', gif], ['image/webp', webp], ['video/webm', video]]
const stats = sources.map(([mime]) => ({ mime, timings: [], blank: 0, maxReads: 0, maxBytes: 0, failures: 0 }))
async function run(i) {
  const [mimeType, data] = sources[i]
  const stat = stats[i]
  let reads = 0, bytes = 0
  const start = performance.now()
  const worker = new AbortController()
  try {
    const output = await renderThumbnail({ id: 'test', lease: 'none', task: i === 3 ? 'video.thumbnail' : 'image.thumbnail',
      mimeType, sizeBytes: String(data.length), profileVersion: 1 }, {
      signal: worker.signal,
      read: async ({ start: a, end: b }) => {
        reads++; bytes += b - a + 1
        await new Promise(resolve => setTimeout(resolve, 25))
        return data.subarray(a, b + 1)
      },
    })
    stat.timings.push(performance.now() - start)
    const pixels = await sharp(output).resize(12, 12).removeAlpha().raw().toBuffer()
    if (!pixels.some(v => v > 32)) stat.blank++
  } catch { stat.failures++ }
  stat.maxReads = Math.max(stat.maxReads, reads)
  stat.maxBytes = Math.max(stat.maxBytes, bytes)
}
const start = performance.now()
let rounds = 0
while (rounds < attempts || performance.now() - start < minimumSeconds * 1000) {
  await Promise.all(sources.map((_, i) => run(i)))
  rounds++
}
const peak = (() => { try { return Number(readFileSync('/sys/fs/cgroup/memory.peak', 'utf8')) } catch { return null } })()
console.log(JSON.stringify({ rounds, seconds: (performance.now() - start) / 1000, peak, stats: stats.map(({timings, ...values}) => {
  timings.sort((a,b) => a-b)
  const quantile = q => Number(timings[Math.ceil(timings.length * q) - 1]?.toFixed(2))
  return {...values, p50: quantile(.5), p95: quantile(.95)}
}) }))
if (stats.some((s, i) => s.failures || s.maxReads > (i === 3 ? 12 : 1) || s.maxBytes > 8 * 1024 * 1024)) process.exitCode = 1
