#!/usr/bin/env node
// Self-contained smart-video benchmark/fixture tool.
//
// Generate (host, needs ffmpeg + ffprobe):
//   node benchmarks/smart-video.mjs --generate DIR
//
// Verify (built backend image/container, after `npm run build`):
//   node benchmarks/smart-video.mjs --check DIR
//
// Fixtures are synthetic 64 s, 320x180, 15 fps videos with an 8 s dark
// opening that occupies more than the old 512 KiB byte window. Content after
// the opening is split into eight 7 s solid-colour scenes with moving
// high-contrast shapes so a decoded frame's colour identifies its timestamp
// interval without trusting renderer logs.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'

const execFileAsync = promisify(execFile)
const WIDTH = 320
const HEIGHT = 180
const FPS = 15
const DURATION = 64
const INTRO_SECONDS = 8
const SEGMENT_SECONDS = 7

// Acceptance constants mirrored from docs/smart-thumbnail-generation.md.
const VIDEO_WINDOW_BYTES = 512 * 1024
const MAX_RANGE_BYTES = 1024 * 1024
const MAX_TOTAL_READ_BYTES = 8 * 1024 * 1024
const MAX_READ_REQUESTS = 12
const MAX_CANDIDATES = 8
const MAX_EDGE = 384
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const MIN_FIXTURE_BYTES = 8 * 1024 * 1024
const MAX_FIXTURE_BYTES = 24 * 1024 * 1024
const MAX_TOTAL_FIXTURE_BYTES = 64 * 1024 * 1024

const SEGMENTS = [
  { name: 'black-intro', start: 0, end: 8, rgb: [0, 0, 0], intro: true },
  { name: 'red', start: 8, end: 15, rgb: [235, 45, 45], hex: '0xeb2d2d' },
  { name: 'green', start: 15, end: 22, rgb: [45, 190, 65], hex: '0x2dbe41' },
  { name: 'blue', start: 22, end: 29, rgb: [45, 85, 235], hex: '0x2d55eb' },
  { name: 'yellow', start: 29, end: 36, rgb: [235, 215, 45], hex: '0xebd72d' },
  { name: 'cyan', start: 36, end: 43, rgb: [45, 200, 210], hex: '0x2dc8d2' },
  { name: 'magenta', start: 43, end: 50, rgb: [210, 55, 195], hex: '0xd237c3' },
  { name: 'orange', start: 50, end: 57, rgb: [245, 135, 35], hex: '0xf58723' },
  { name: 'violet', start: 57, end: 64, rgb: [140, 70, 235], hex: '0x8c46eb' },
]

const FIXTURES = [
  {
    id: 'h264-faststart-mp4',
    file: 'h264-faststart.mp4',
    mime: 'video/mp4',
    codec: 'h264',
    container: 'mp4',
    muxer: 'mp4',
    moov: 'head',
    videoArgs: [
      '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2',
      '-pix_fmt', 'yuv420p', '-b:v', '1500k', '-maxrate', '1800k', '-bufsize', '3000k',
      '-g', '30', '-keyint_min', '30', '-sc_threshold', '0', '-movflags', '+faststart',
    ],
  },
  {
    id: 'h264-tail-mov',
    file: 'h264-tail.mov',
    mime: 'video/quicktime',
    codec: 'h264',
    container: 'mov',
    muxer: 'mov',
    moov: 'tail',
    videoArgs: [
      '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2',
      '-pix_fmt', 'yuv420p', '-b:v', '1500k', '-maxrate', '1800k', '-bufsize', '3000k',
      '-g', '30', '-keyint_min', '30', '-sc_threshold', '0',
    ],
  },
  {
    id: 'vp8-webm',
    file: 'vp8.webm',
    mime: 'video/webm',
    codec: 'vp8',
    container: 'webm',
    muxer: 'webm',
    cues: true,
    videoArgs: [
      '-c:v', 'libvpx', '-threads', '1', '-deadline', 'realtime', '-cpu-used', '8',
      '-pix_fmt', 'yuv420p', '-b:v', '1500k', '-minrate', '1500k', '-maxrate', '1500k',
      '-bufsize', '3000k', '-g', '30', '-auto-alt-ref', '0',
    ],
  },
  {
    id: 'vp9-webm',
    file: 'vp9.webm',
    mime: 'video/webm',
    codec: 'vp9',
    container: 'webm',
    muxer: 'webm',
    cues: true,
    videoArgs: [
      '-c:v', 'libvpx-vp9', '-threads', '2', '-deadline', 'realtime', '-cpu-used', '8',
      '-row-mt', '0', '-pix_fmt', 'yuv420p', '-b:v', '1500k', '-minrate', '1500k',
      '-maxrate', '1500k', '-bufsize', '3000k', '-g', '30',
    ],
  },
]

const MANIFEST_NAME = 'manifest.json'
const MANIFEST_SCHEMA = '9drive-smart-video-fixtures@1'

function printUsage() {
  console.error('Usage: node benchmarks/smart-video.mjs --generate DIR | --check DIR')
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function filterGraph() {
  const chains = []
  const labels = []

  // Dark opening with dim temporal noise: still visually black (mean luminance
  // around 8/255) but large enough that the first 512 KiB contains no content.
  chains.push(
    '[0:v]noise=alls=20:allf=t,setsar=1,format=yuv420p[v0]',
  )
  labels.push('[v0]')

  for (let i = 1; i < SEGMENTS.length; i++) {
    const seg = SEGMENTS[i]
    assert.ok(seg.hex, 'content segment needs a colour')
    const boxA = "drawbox=x=mod(t*90\\,in_w-70):y=mod(t*45\\,in_h-50):w=70:h=50:color=black@0.65:t=fill"
    const boxB = "drawbox=x=mod(in_w-50-t*70\\,in_w-50):y=mod(in_h-40-t*30\\,in_h-40):w=50:h=40:color=white@0.75:t=fill"
    chains.push(
      `[${i}:v]drawgrid=w=40:h=45:t=2:c=white@0.35,${boxA},${boxB},noise=alls=6:allf=t,setsar=1,format=yuv420p[v${i}]`,
    )
    labels.push(`[v${i}]`)
  }
  chains.push(`${labels.join('')}concat=n=${SEGMENTS.length}:v=1:a=0[out]`)
  return chains.join(';')
}

function ffmpegInputs() {
  const inputs = ['-f', 'lavfi', '-i', `color=c=black:s=${WIDTH}x${HEIGHT}:r=${FPS}:d=${INTRO_SECONDS}`]
  for (let i = 1; i < SEGMENTS.length; i++) {
    inputs.push(
      '-f', 'lavfi', '-i',
      `color=c=${SEGMENTS[i].hex}:s=${WIDTH}x${HEIGHT}:r=${FPS}:d=${SEGMENT_SECONDS}`,
    )
  }
  return inputs
}

function parseTopLevelBoxes(bytes) {
  const boxes = []
  let offset = 0
  while (offset + 8 <= bytes.length) {
    let size = bytes.readUInt32BE(offset)
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    let header = 8
    if (size === 1) {
      if (offset + 16 > bytes.length) break
      const large = bytes.readBigUInt64BE(offset + 8)
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) break
      size = Number(large)
      header = 16
    } else if (size === 0) {
      size = bytes.length - offset
    }
    if (size < header || offset + size > bytes.length) break
    boxes.push({ type, offset, size })
    offset += size
  }
  return boxes
}

const WEBM_CUES_ID = Buffer.from([0x1c, 0x53, 0xbb, 0x6b])
const EBML_ID = Buffer.from([0x1a, 0x45, 0xdf, 0xa3])

function inspectContainer(bytes, spec) {
  if (spec.container === 'webm') {
    assert.equal(bytes.subarray(0, 4).equals(EBML_ID), true, `${spec.file}: missing EBML header`)
    assert.ok(bytes.indexOf(WEBM_CUES_ID) >= 0, `${spec.file}: missing WebM Cues index`)
    return { seekableIndex: 'webm-cues' }
  }
  const boxes = parseTopLevelBoxes(bytes)
  const moov = boxes.find(box => box.type === 'moov')
  const mdat = boxes.find(box => box.type === 'mdat')
  assert.ok(moov, `${spec.file}: missing moov box`)
  assert.ok(mdat, `${spec.file}: missing mdat box`)
  if (spec.moov === 'head') {
    assert.ok(moov.offset < mdat.offset, `${spec.file}: moov is not before mdat`)
    assert.ok(moov.offset < VIDEO_WINDOW_BYTES, `${spec.file}: moov is not in the head window`)
    assert.ok(moov.offset + moov.size < VIDEO_WINDOW_BYTES, `${spec.file}: faststart moov is too large`)
    return { seekableIndex: 'mp4-faststart', moovOffset: moov.offset, moovSize: moov.size }
  }
  assert.ok(mdat.offset < moov.offset, `${spec.file}: moov is not after mdat`)
  assert.ok(moov.offset > VIDEO_WINDOW_BYTES, `${spec.file}: tail moov is inside the head window`)
  return { seekableIndex: 'mov-tail-moov', moovOffset: moov.offset, moovSize: moov.size }
}

async function runFfmpeg(args, cwd, label) {
  try {
    const { stderr, stdout } = await execFileAsync('ffmpeg', args, {
      cwd,
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
      killSignal: 'SIGKILL',
    })
    return { stderr, stdout }
  } catch (error) {
    const detail = error?.stderr ? String(error.stderr).slice(-1200) : String(error?.message ?? error)
    throw new Error(`${label}: ffmpeg failed: ${detail}`)
  }
}

async function probeVideo(filePath) {
  let stdout
  try {
    const result = await execFileAsync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries',
      'format=duration:stream=codec_name,width,height,r_frame_rate:packet=pts_time,size,flags',
      '-of', 'json', filePath,
    ], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' })
    stdout = result.stdout
  } catch (error) {
    const detail = error?.stderr ? String(error.stderr).slice(-800) : String(error?.message ?? error)
    throw new Error(`${path.basename(filePath)}: ffprobe failed (is ffprobe installed with ffmpeg?): ${detail}`)
  }
  const parsed = JSON.parse(stdout)
  const stream = parsed.streams?.[0]
  assert.ok(stream, `${path.basename(filePath)}: no video stream`)
  const duration = Number(parsed.format?.duration)
  assert.ok(Number.isFinite(duration) && duration >= 60, `${path.basename(filePath)}: duration ${duration} < 60s`)
  const packets = parsed.packets ?? []
  assert.ok(packets.length > 0, `${path.basename(filePath)}: no packets`)
  let introPacketBytes = 0
  const keyframes = []
  for (const packet of packets) {
    const pts = Number(packet.pts_time)
    const size = Number(packet.size)
    if (Number.isFinite(pts) && pts < INTRO_SECONDS) introPacketBytes += size
    if (typeof packet.flags === 'string' && packet.flags.includes('K') && Number.isFinite(pts)) {
      keyframes.push(pts)
    }
  }
  keyframes.sort((a, b) => a - b)
  return { duration, stream, introPacketBytes, keyframes }
}

async function generate(targetDir) {
  const dir = path.resolve(targetDir)
  await mkdir(dir, { recursive: true })
  const existing = await readdir(dir)
  assert.equal(existing.length, 0, `refusing to generate into non-empty directory: ${dir}`)

  let ffmpegVersion = 'unknown'
  try {
    const { stdout } = await execFileAsync('ffmpeg', ['-version'], { timeout: 15_000, encoding: 'utf8' })
    ffmpegVersion = stdout.split('\n')[0].trim()
  } catch (error) {
    throw new Error(`ffmpeg is required for --generate: ${error?.message ?? error}`)
  }
  try {
    await execFileAsync('ffprobe', ['-version'], { timeout: 15_000, encoding: 'utf8' })
  } catch (error) {
    throw new Error(`ffprobe is required for --generate: ${error?.message ?? error}`)
  }

  const inputs = ffmpegInputs()
  const graph = filterGraph()
  const generated = []
  let totalBytes = 0

  for (const spec of FIXTURES) {
    const partial = path.join(dir, `.partial-${spec.file}`)
    const target = path.join(dir, spec.file)
    const args = [
      '-y', '-v', 'error',
      ...inputs,
      '-filter_complex', graph,
      '-map', '[out]',
      ...spec.videoArgs,
      '-t', String(DURATION),
      '-an', '-sn', '-dn',
      '-f', spec.muxer,
      partial,
    ]
    try {
      await runFfmpeg(args, dir, spec.file)
      const fileStat = await stat(partial)
      assert.ok(
        fileStat.size > MIN_FIXTURE_BYTES && fileStat.size <= MAX_FIXTURE_BYTES,
        `${spec.file}: size ${fileStat.size} outside (${MIN_FIXTURE_BYTES}, ${MAX_FIXTURE_BYTES}]`,
      )
      totalBytes += fileStat.size
      assert.ok(totalBytes <= MAX_TOTAL_FIXTURE_BYTES, 'generated fixtures exceed total size limit')
      await rename(partial, target)

      const bytes = await readFile(target)
      assert.ok(bytes.length > MIN_FIXTURE_BYTES, `${spec.file}: not larger than ${MIN_FIXTURE_BYTES} bytes`)
      const container = inspectContainer(bytes, spec)
      const probed = await probeVideo(target)
      assert.equal(probed.stream.codec_name, spec.codec, `${spec.file}: unexpected codec`)
      assert.equal(probed.stream.width, WIDTH, `${spec.file}: unexpected width`)
      assert.equal(probed.stream.height, HEIGHT, `${spec.file}: unexpected height`)
      assert.ok(probed.duration >= 60, `${spec.file}: duration below 60s`)
      assert.ok(
        probed.introPacketBytes > VIDEO_WINDOW_BYTES,
        `${spec.file}: opening only ${probed.introPacketBytes} bytes, not larger than old ${VIDEO_WINDOW_BYTES}-byte window`,
      )
      assert.ok(
        probed.keyframes.some(t => t >= INTRO_SECONDS - 0.1 && t <= INTRO_SECONDS + 0.5),
        `${spec.file}: no keyframe near the content boundary`,
      )
      let largestGap = 0
      for (let i = 1; i < probed.keyframes.length; i++) {
        largestGap = Math.max(largestGap, probed.keyframes[i] - probed.keyframes[i - 1])
      }
      assert.ok(
        probed.keyframes.length >= 10 && largestGap <= 2.5,
        `${spec.file}: keyframes are not feasible (${probed.keyframes.length}, max gap ${largestGap}s)`,
      )

      generated.push({
        id: spec.id,
        file: spec.file,
        mime: spec.mime,
        codec: spec.codec,
        container: spec.container,
        moov: spec.moov ?? null,
        cues: spec.cues ?? false,
        bytes: bytes.length,
        sha256: sha256(bytes),
        durationSeconds: probed.duration,
        introPacketBytes: probed.introPacketBytes,
        keyframes: {
          count: probed.keyframes.length,
          first: probed.keyframes[0],
          last: probed.keyframes[probed.keyframes.length - 1],
          largestGapSeconds: Number(largestGap.toFixed(3)),
          nearIntroBoundary: probed.keyframes.find(t => t >= INTRO_SECONDS - 0.1),
        },
        ...container,
      })
      // Drop the buffer before moving to the next fixture to keep generation RSS bounded.
    } catch (error) {
      await rm(partial, { force: true }).catch(() => undefined)
      throw error
    }
    console.log(`generated ${spec.file} (${generated[generated.length - 1].bytes} bytes)`)
  }

  const manifest = {
    schema: MANIFEST_SCHEMA,
    generator: 'backend/benchmarks/smart-video.mjs',
    ffmpegVersion,
    generatedAt: new Date().toISOString(),
    width: WIDTH,
    height: HEIGHT,
    fps: FPS,
    durationSeconds: DURATION,
    introSeconds: INTRO_SECONDS,
    videoWindowBytes: VIDEO_WINDOW_BYTES,
    segments: SEGMENTS.map(seg => ({
      name: seg.name,
      start: seg.start,
      end: seg.end,
      rgb: seg.rgb,
      intro: !!seg.intro,
    })),
    fixtures: generated,
  }
  await writeFile(path.join(dir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  console.log(JSON.stringify({
    generated: dir,
    manifest: path.join(dir, MANIFEST_NAME),
    totalBytes,
    files: generated.map(item => ({ id: item.id, file: item.file, bytes: item.bytes })),
  }, null, 2))
}

function colorDistance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

function meanRgbFromRgba(rgba) {
  let r = 0, g = 0, b = 0, weight = 0
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const alpha = rgba[i + 3] / 255
    if (alpha === 0) continue
    r += rgba[i] * alpha
    g += rgba[i + 1] * alpha
    b += rgba[i + 2] * alpha
    weight += alpha
  }
  if (weight === 0) return null
  return [r / weight, g / weight, b / weight]
}

function meanRgbFromRaw(raw, channels) {
  let r = 0, g = 0, b = 0
  const pixels = raw.length / channels
  for (let i = 0; i < raw.length; i += channels) {
    r += raw[i]
    g += raw[i + 1]
    b += raw[i + 2]
  }
  return [r / pixels, g / pixels, b / pixels]
}

function assertMeanMatchesTimeline(mean, seconds, manifest, label) {
  assert.ok(mean, `${label}: frame has no visible pixels`)
  const tolerance = 0.45
  const near = manifest.segments.filter(seg =>
    seconds + tolerance >= seg.start && seconds - tolerance <= seg.end,
  )
  assert.ok(near.length > 0, `${label}: timestamp ${seconds}s outside manifest timeline`)
  const luminance = (mean[0] + mean[1] + mean[2]) / 3
  const spread = Math.max(...mean) - Math.min(...mean)
  for (const seg of near) {
    if (seg.intro) {
      if (luminance < 45 && spread < 30) return seg
    } else if (luminance > 55 && colorDistance(mean, seg.rgb) <= 80) {
      return seg
    }
  }
  throw new Error(
    `${label}: pixels rgb(${mean.map(v => v.toFixed(1)).join(',')}) do not match timeline at ${seconds.toFixed(3)}s ` +
    `(${near.map(seg => seg.name).join('/')})`,
  )
}

function makeSourceReader(source) {
  const tracker = {
    calls: 0,
    bytes: 0,
    maxRange: 0,
    maxEnd: -1,
    requests: [],
  }
  const read = async (start, end, total, signal) => {
    assert.equal(total, source.length, 'read called with wrong total size')
    assert.ok(Number.isSafeInteger(start) && Number.isSafeInteger(end), 'non-integer range')
    assert.ok(start >= 0 && end >= start && end < total, `invalid range ${start}-${end}/${total}`)
    if (signal?.aborted) throw signal.reason ?? new Error('aborted')
    const length = end - start + 1
    tracker.calls++
    tracker.bytes += length
    tracker.maxRange = Math.max(tracker.maxRange, length)
    tracker.maxEnd = Math.max(tracker.maxEnd, end)
    tracker.requests.push([start, end])
    return Buffer.from(source.subarray(start, end + 1))
  }
  return { read, tracker }
}

function timeoutSignal(ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('benchmark timeout')), ms)
  timer.unref?.()
  return { signal: controller.signal, clear: () => clearTimeout(timer) }
}

function validateCandidates(candidates, manifest, fixture, label) {
  assert.ok(Array.isArray(candidates), `${label}: videoFrames must return an array`)
  assert.ok(candidates.length > 0, `${label}: videoFrames returned empty (native helper unavailable or failed)`)
  assert.ok(candidates.length <= MAX_CANDIDATES, `${label}: ${candidates.length} candidates exceeds ${MAX_CANDIDATES}`)
  const duration = manifest.durationSeconds
  const times = []
  for (const [index, candidate] of candidates.entries()) {
    const where = `${label}[${index}]`
    assert.ok(candidate && typeof candidate === 'object', `${where}: invalid candidate`)
    assert.ok(Buffer.isBuffer(candidate.rgba), `${where}: rgba must be a Buffer`)
    assert.ok(Number.isInteger(candidate.width) && candidate.width > 0, `${where}: invalid width`)
    assert.ok(Number.isInteger(candidate.height) && candidate.height > 0, `${where}: invalid height`)
    assert.ok(candidate.width <= MAX_EDGE && candidate.height <= MAX_EDGE, `${where}: exceeds ${MAX_EDGE}px`)
    assert.ok(
      candidate.width <= manifest.width && candidate.height <= manifest.height,
      `${where}: enlarged ${candidate.width}x${candidate.height} beyond ${manifest.width}x${manifest.height}`,
    )
    assert.ok(
      Math.abs(candidate.width / candidate.height - manifest.width / manifest.height) <= 0.05,
      `${where}: aspect ratio changed`,
    )
    assert.equal(candidate.rgba.length, candidate.width * candidate.height * 4, `${where}: rgba length mismatch`)
    assert.ok(Number.isFinite(candidate.time), `${where}: non-finite time`)
    assert.ok(candidate.time >= 0 && candidate.time <= 1, `${where}: time outside [0,1]`)
    const seconds = candidate.time * duration
    const frames = seconds * manifest.fps
    assert.ok(
      Math.abs(frames - Math.round(frames)) <= 0.25,
      `${where}: time ${candidate.time} (${seconds.toFixed(3)}s) is not on the ${manifest.fps}fps presentation grid`,
    )
    const mean = meanRgbFromRgba(candidate.rgba)
    assertMeanMatchesTimeline(mean, seconds, manifest, where)
    times.push(candidate.time)
  }

  const sorted = [...times].sort((a, b) => a - b)
  const unique = []
  for (const time of sorted) {
    if (unique.length === 0 || time - unique[unique.length - 1] > 0.0001) unique.push(time)
  }
  assert.ok(unique.length >= 3, `${label}: only ${unique.length} distinct presentation timestamps`)

  const thirds = { first: 0, middle: 0, last: 0 }
  for (const time of unique) {
    const seconds = time * duration
    if (seconds < duration / 3) thirds.first++
    else if (seconds < (2 * duration) / 3) thirds.middle++
    else thirds.last++
  }
  assert.ok(thirds.first > 0, `${label}: no candidate in first third`)
  assert.ok(thirds.middle > 0, `${label}: no candidate in middle third`)
  assert.ok(thirds.last > 0, `${label}: no candidate in last third`)

  return { uniqueTimes: unique, thirds }
}

function meanAbsPixelDiff(raw3, rgba4, stride = 7) {
  const pixels = raw3.length / 3
  let sum = 0
  let count = 0
  for (let p = 0; p < pixels; p += stride) {
    const i3 = p * 3
    const i4 = p * 4
    sum += Math.abs(raw3[i3] - rgba4[i4])
    sum += Math.abs(raw3[i3 + 1] - rgba4[i4 + 1])
    sum += Math.abs(raw3[i3 + 2] - rgba4[i4 + 2])
    count += 3
  }
  return sum / count
}

function assertReadCaps(tracker, fixture, label) {
  assert.ok(tracker.calls > 0, `${label}: no source reads`)
  assert.ok(tracker.calls <= MAX_READ_REQUESTS, `${label}: ${tracker.calls} reads exceeds ${MAX_READ_REQUESTS}`)
  assert.ok(tracker.bytes <= MAX_TOTAL_READ_BYTES, `${label}: ${tracker.bytes} bytes exceeds ${MAX_TOTAL_READ_BYTES}`)
  assert.ok(tracker.maxRange <= MAX_RANGE_BYTES, `${label}: range ${tracker.maxRange} exceeds ${MAX_RANGE_BYTES}`)
  assert.ok(
    tracker.maxEnd >= VIDEO_WINDOW_BYTES,
    `${label}: never read beyond the first ${VIDEO_WINDOW_BYTES}-byte window`,
  )
  assert.ok(
    tracker.bytes < fixture.bytes,
    `${label}: requested ${tracker.bytes} bytes vs ${fixture.bytes}-byte source (must not fetch whole file)`,
  )
  const sorted = [...tracker.requests].sort((a, b) => a[0] - b[0])
  for (let i = 1; i < sorted.length; i++) {
    assert.ok(
      sorted[i - 1][1] < sorted[i][0],
      `${label}: duplicate or overlapping provider range ${JSON.stringify(sorted[i - 1])} / ${JSON.stringify(sorted[i])}`,
    )
  }
}

async function checkFixture(fixture, manifest, modules) {
  const filePath = path.join(manifest._dir, fixture.file)
  const bytes = await readFile(filePath)
  assert.ok(bytes.length > MIN_FIXTURE_BYTES, `${fixture.file}: not > 8 MiB`)
  assert.equal(bytes.length, fixture.bytes, `${fixture.file}: manifest size mismatch`)
  assert.equal(sha256(bytes), fixture.sha256, `${fixture.file}: manifest hash mismatch`)
  assert.ok(manifest.durationSeconds >= 60, 'manifest duration below 60s')
  assert.ok(
    fixture.durationSeconds >= 60 && Math.abs(fixture.durationSeconds - manifest.durationSeconds) < 0.1,
    `${fixture.file}: manifest duration mismatch`,
  )
  assert.ok(manifest.introSeconds > 0, 'manifest missing intro duration')
  assert.ok(
    fixture.introPacketBytes > VIDEO_WINDOW_BYTES,
    `${fixture.file}: manifest opening is not larger than the old ${VIDEO_WINDOW_BYTES}-byte window`,
  )
  const container = inspectContainer(bytes, fixture)
  assert.equal(container.seekableIndex, fixture.seekableIndex, `${fixture.file}: unexpected index layout`)

  const total = bytes.length
  const { signal, clear } = timeoutSignal(35_000)
  try {
    // 1. Direct video-reader / budget exercise with actual timestamps.
    const directReader = makeSourceReader(bytes)
    const candidates = await modules.sampleVideo(total, directReader.read, signal)
    const candidateInfo = validateCandidates(candidates, manifest, fixture, `${fixture.file}:videoFrames`)
    assertReadCaps(directReader.tracker, fixture, `${fixture.file}:videoFrames`)

    // 2. Full built renderer exercise and published WebP inspection.
    const renderReader = makeSourceReader(bytes)
    const claim = {
      id: `bench-${fixture.id}`,
      lease: 'benchmark-lease',
      task: 'video.thumbnail',
      mimeType: fixture.mime,
      sizeBytes: String(total),
      profileVersion: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }
    const output = await modules.renderer.renderThumbnail(claim, renderReader.read, signal)
    assert.ok(Buffer.isBuffer(output), `${fixture.file}: renderer must return a Buffer`)
    assert.ok(output.length > 0 && output.length <= MAX_OUTPUT_BYTES, `${fixture.file}: output ${output.length} bytes exceeds 2 MiB`)
    assertReadCaps(renderReader.tracker, fixture, `${fixture.file}:renderer`)

    const meta = await sharp(output).metadata()
    assert.equal(meta.format, 'webp', `${fixture.file}: published bytes are not WebP`)
    assert.ok(meta.width > 0 && meta.height > 0, `${fixture.file}: missing dimensions`)
    assert.ok(meta.width <= MAX_EDGE && meta.height <= MAX_EDGE, `${fixture.file}: output exceeds 384px`)
    assert.ok(meta.width <= manifest.width && meta.height <= manifest.height, `${fixture.file}: output enlarged`)
    assert.ok(
      Math.abs(meta.width / meta.height - manifest.width / manifest.height) <= 0.05,
      `${fixture.file}: output aspect ratio changed`,
    )
    assert.ok(!meta.pages || meta.pages === 1, `${fixture.file}: output is animated`)
    assert.equal(meta.exif, undefined, `${fixture.file}: output retains EXIF`)
    assert.equal(meta.icc, undefined, `${fixture.file}: output retains ICC metadata`)
    assert.equal(meta.xmp, undefined, `${fixture.file}: output retains XMP metadata`)
    assert.equal(meta.orientation, undefined, `${fixture.file}: output retains orientation tag`)

    const { data: raw, info: rawInfo } = await sharp(output).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    assert.equal(rawInfo.channels, 3, `${fixture.file}: unexpected raw channel count`)
    const outputMean = meanRgbFromRaw(raw, rawInfo.channels)
    const outputLum = (outputMean[0] + outputMean[1] + outputMean[2]) / 3
    assert.ok(outputLum > 55, `${fixture.file}: published pixels are black/dark (luminance ${outputLum.toFixed(1)})`)
    const outputSpread = Math.max(...outputMean) - Math.min(...outputMean)
    assert.ok(outputSpread > 25, `${fixture.file}: published pixels lack colour (spread ${outputSpread.toFixed(1)})`)
    const outputSegment = manifest.segments.find(seg =>
      !seg.intro && colorDistance(outputMean, seg.rgb) <= 85,
    )
    assert.ok(outputSegment, `${fixture.file}: published pixels do not match any content scene colour`)

    // Match the published pixels to the candidate frame at an actual timestamp.
    let best = null
    for (const candidate of candidates) {
      if (candidate.width !== meta.width || candidate.height !== meta.height) continue
      const diff = meanAbsPixelDiff(raw, candidate.rgba)
      if (!best || diff < best.diff) best = { candidate, diff }
    }
    assert.ok(best, `${fixture.file}: no candidate has published output dimensions`)
    assert.ok(best.diff < 35, `${fixture.file}: published frame does not match any candidate (MAE ${best.diff.toFixed(2)})`)
    const chosenSeconds = best.candidate.time * manifest.durationSeconds
    assert.ok(
      chosenSeconds > manifest.introSeconds,
      `${fixture.file}: selected candidate at ${chosenSeconds.toFixed(3)}s is still inside the black intro`,
    )
    const chosenSegment = assertMeanMatchesTimeline(
      meanRgbFromRgba(best.candidate.rgba), chosenSeconds, manifest, `${fixture.file}:selected`,
    )
    assert.equal(chosenSegment.intro, false, `${fixture.file}: selected intro frame`)

    return {
      id: fixture.id,
      file: fixture.file,
      mime: fixture.mime,
      bytes: total,
      seekableIndex: container.seekableIndex,
      candidateCount: candidates.length,
      candidateTimesNormalized: candidates.map(c => Number(c.time.toFixed(6))),
      candidateTimesSeconds: candidates
        .map(c => Number((c.time * manifest.durationSeconds).toFixed(3)))
        .sort((a, b) => a - b),
      distinctTimestampCount: candidateInfo.uniqueTimes.length,
      thirds: candidateInfo.thirds,
      videoFramesReads: {
        calls: directReader.tracker.calls,
        requestedBytes: directReader.tracker.bytes,
        maxRange: directReader.tracker.maxRange,
        maxEnd: directReader.tracker.maxEnd,
      },
      rendererReads: {
        calls: renderReader.tracker.calls,
        requestedBytes: renderReader.tracker.bytes,
        maxRange: renderReader.tracker.maxRange,
        maxEnd: renderReader.tracker.maxEnd,
      },
      published: {
        bytes: output.length,
        width: meta.width,
        height: meta.height,
        meanRgb: outputMean.map(v => Number(v.toFixed(1))),
        matchedCandidateTimeSeconds: Number(chosenSeconds.toFixed(3)),
        matchedScene: outputSegment.name,
        candidateMatchMae: Number(best.diff.toFixed(2)),
      },
    }
  } finally {
    clear()
  }
}

async function check(targetDir) {
  const dir = path.resolve(targetDir)
  const manifestPath = path.join(dir, MANIFEST_NAME)
  let manifest
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read fixture manifest ${manifestPath}: ${error?.message ?? error}`)
  }
  assert.equal(manifest.schema, MANIFEST_SCHEMA, 'unsupported fixture manifest schema')
  assert.ok(manifest.width === WIDTH && manifest.height === HEIGHT, 'unexpected fixture dimensions')
  assert.ok(manifest.durationSeconds >= 60, 'fixture duration must be >= 60s')
  assert.ok(Array.isArray(manifest.fixtures), 'manifest fixtures missing')
  const expectedIds = new Set(FIXTURES.map(spec => spec.id))
  for (const fixture of manifest.fixtures) {
    assert.ok(expectedIds.has(fixture.id), `unexpected fixture id ${fixture.id}`)
    expectedIds.delete(fixture.id)
  }
  assert.equal(expectedIds.size, 0, `manifest missing fixtures: ${[...expectedIds].join(', ')}`)
  for (const spec of FIXTURES) {
    const fixture = manifest.fixtures.find(item => item.id === spec.id)
    assert.ok(fixture, `missing fixture ${spec.id}`)
    assert.equal(fixture.file, spec.file)
    assert.equal(fixture.mime, spec.mime)
  }
  manifest._dir = dir

  const { sampleVideo } = await import('../dist/modules/media-frames/sample.js')
  const renderer = await import('../dist/modules/media-renderer/renderer.js')
  const results = []
  for (const fixture of manifest.fixtures) {
    results.push(await checkFixture(fixture, manifest, { sampleVideo, renderer }))
  }

  console.log(JSON.stringify({
    ok: true,
    checkDir: dir,
    fixtures: results,
  }, null, 2))
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length === 2 && args[0] === '--generate') {
    await generate(args[1])
    return
  }
  if (args.length === 2 && args[0] === '--check') {
    await check(args[1])
    return
  }
  printUsage()
  process.exitCode = 2
}

main().catch(error => {
  console.error(error?.stack ?? String(error))
  process.exitCode = 1
})
