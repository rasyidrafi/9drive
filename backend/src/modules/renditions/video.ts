import { spawn } from 'node:child_process'
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'

export type VideoResult = { state: 'ready' | 'original'; hls?: string; remux?: string; poster?: string }

// These are per-process limits, not a substitute for worker cgroup, scratch
// disk, concurrency and wall-clock quotas. In particular -max_alloc is a
// per-allocation limit. Only local, self-contained container demuxers are
// allowed; MOV's external data references are disabled by FFmpeg by default.
const INPUT_FORMATS = 'mov,matroska,webm,avi,mpegts,mpeg,flv,ogg,asf'
const MAX_PIXELS = 4096 * 4096
const MAX_DURATION = 4 * 60 * 60
const MAX_REPORT = 1024 * 1024
const PROBE_TIMEOUT = 30_000
const ENCODE_TIMEOUT = 2 * 60 * 60_000
const BITRATES: Record<number, number> = { 360: 600_000, 480: 1_200_000, 720: 2_500_000, 1080: 5_000_000 }

type ObjectValue = Record<string, unknown>
type Probe = { streams?: ObjectValue[]; format?: ObjectValue }
type Source = {
  video: ObjectValue; audio?: ObjectValue; duration: number; width: number; height: number
  bitrate: number; fps: number; mp4: boolean; compatible: boolean
}
type Variant = { height: number; width: number; actualHeight: number; durations: number[]; bandwidth: number; average: number; codecs?: string }

function aborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('video rendition aborted', { cause: signal.reason })
}

// Bounded output, no shell or stdin, and always reap the child before cleanup
// or GPU fallback. Never include ffmpeg stderr (which can contain paths) in an
// error returned to the caller.
export async function runVideoTool(program: 'ffmpeg' | 'ffprobe', args: string[], signal: AbortSignal, timeout: number, maxOutput = MAX_REPORT): Promise<{ code: number | null; output: Buffer }> {
  aborted(signal)
  return new Promise((resolveRun, reject) => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' }
    for (const key of ['CUDA_VISIBLE_DEVICES', 'NVIDIA_VISIBLE_DEVICES', 'NVIDIA_DRIVER_CAPABILITIES', 'LD_LIBRARY_PATH']) {
      if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'], env })
    const chunks: Buffer[] = []
    let stdout = 0, stderr = 0, overflow = false, timedOut = false, error: Error | undefined
    const kill = () => { try { child.kill('SIGKILL') } catch { /* already exited */ } }
    const onAbort = () => kill()
    const timer = setTimeout(() => { timedOut = true; kill() }, timeout)
    timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    child.on('error', e => { error = e })
    child.stdout.on('error', e => { error = e; kill() })
    child.stderr.on('error', e => { error = e; kill() })
    child.stdout.on('data', (part: Buffer) => {
      stdout += part.length
      if (stdout > maxOutput) { overflow = true; kill() } else chunks.push(part)
    })
    child.stderr.on('data', (part: Buffer) => {
      stderr += part.length
      if (stderr > 64 * 1024) { overflow = true; kill() }
    })
    child.on('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (signal.aborted) return reject(new Error('video rendition aborted', { cause: signal.reason }))
      if (error) return reject(error)
      if (timedOut) return reject(new Error(`${program} timed out`))
      if (overflow) return reject(new Error(`${program} report exceeded limit`))
      resolveRun({ code, output: Buffer.concat(chunks) })
    })
  })
}

export const videoInputOptions = (input: string) => [
  '-protocol_whitelist', 'file,pipe', '-format_whitelist', INPUT_FORMATS,
  '-max_alloc', String(64 * 1024 * 1024), '-max_streams', '16',
  '-probesize', '5000000', '-analyzeduration', '10000000',
  '-threads', '2', '-max_pixels', String(MAX_PIXELS), '-i', input,
]

async function probe(input: string, signal: AbortSignal, hls = false): Promise<Probe> {
  const options = hls
    ? ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'hls,mov', '-max_streams', '16', '-i', input]
    : videoInputOptions(input)
  const result = await runVideoTool('ffprobe', ['-v', 'error', ...options, '-show_streams', '-show_format',
    ...(hls ? ['-show_data'] : []), '-of', 'json'], signal, PROBE_TIMEOUT)
  if (result.code !== 0) throw new Error('video probe failed')
  try { return JSON.parse(result.output.toString('utf8')) as Probe } catch { throw new Error('invalid video probe report') }
}

function object(value: unknown): ObjectValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {}
}
function number(value: unknown): number {
  if (typeof value !== 'string' && typeof value !== 'number') return NaN
  return Number(value)
}
function streamIndex(stream: ObjectValue): string {
  const index = number(stream.index)
  if (!Number.isSafeInteger(index) || index < 0 || index >= 16) throw new Error('invalid video stream index')
  return String(index)
}
function frameRate(value: unknown): number {
  if (typeof value !== 'string' || !/^\d+\/\d+$/.test(value)) return 30
  const [n, d] = value.split('/').map(Number)
  const rate = n / d
  return Number.isFinite(rate) && rate > 0 && rate <= 120 ? rate : 30
}
function rotation(video: ObjectValue): number {
  const side = Array.isArray(video.side_data_list) ? video.side_data_list : []
  const raw = side.map(object).find(item => item.rotation !== undefined)?.rotation ?? object(video.tags).rotate ?? 0
  const angle = number(raw)
  if (!Number.isFinite(angle) || Math.abs(angle - Math.round(angle / 90) * 90) > 0.01) throw new Error('unsupported video rotation')
  return ((Math.round(angle / 90) * 90) % 360 + 360) % 360
}
function sourceInfo(report: Probe, size: number): Source {
  const streams = Array.isArray(report.streams) ? report.streams : []
  const video = streams.find(s => s.codec_type === 'video' && number(object(s.disposition).attached_pic ?? 0) !== 1)
  const audio = streams.find(s => s.codec_type === 'audio')
  if (!video) throw new Error('video stream missing')
  streamIndex(video)
  if (audio) streamIndex(audio)
  const rawWidth = number(video.width), rawHeight = number(video.height)
  const duration = number(object(report.format).duration)
  if (!Number.isInteger(rawWidth) || !Number.isInteger(rawHeight) || rawWidth < 2 || rawHeight < 2 ||
      rawWidth * rawHeight > MAX_PIXELS || !Number.isFinite(duration) || duration <= 0 || duration > MAX_DURATION) {
    throw new Error('video dimensions or duration outside rendition limits')
  }
  const rotated = rotation(video) % 180 !== 0
  const width = rotated ? rawHeight : rawWidth, height = rotated ? rawWidth : rawHeight
  const format = object(report.format)
  const names = typeof format.format_name === 'string' ? format.format_name.split(',') : []
  // QuickTime is not assumed to be an MP4, even though both use the MOV demuxer.
  const brand = String(object(format.tags).major_brand ?? '').trim().toLowerCase()
  const mp4 = names.includes('mp4') && brand !== 'qt'
  const profile = String(video.profile ?? '').toLowerCase()
  const videoCompatible = video.codec_name === 'h264' && video.pix_fmt === 'yuv420p' &&
    ['baseline', 'constrained baseline', 'main', 'high'].includes(profile)
  const audioCompatible = !audio || (audio.codec_name === 'aac' && audio.profile === 'LC' &&
    number(audio.channels) <= 2 && number(audio.channels) > 0)
  const measured = number(format.bit_rate)
  const bitrate = Number.isFinite(measured) && measured > 0 ? measured : size * 8 / duration
  return { video, audio, duration, width, height, bitrate, fps: frameRate(video.avg_frame_rate), mp4, compatible: videoCompatible && audioCompatible }
}

export async function inspectVideo(input: string, size: number, signal: AbortSignal) {
  return sourceInfo(await probe(input, signal), size)
}

function configuredTiers(): number[] {
  const setting = process.env.RENDITION_TIERS?.trim()
  if (!setting) return [480, 720]
  const parts = setting.split(',').map(s => s.trim())
  if (parts.some(s => !/^(360|480|720|1080)$/.test(s))) throw new Error('invalid RENDITION_TIERS')
  return [...new Set(parts.map(Number))].sort((a, b) => a - b)
}
function tiers(height: number): number[] {
  const configured = configuredTiers().filter(tier => tier <= height)
  // A small source still gets one useful rendition, never an upscaled ladder.
  return configured.length ? configured : [Math.floor(height / 2) * 2]
}
function tierBitrate(height: number): number {
  return BITRATES[height] ?? Math.max(100_000, Math.round(600_000 * height / 360))
}

// Inspect only top-level box headers, not media payloads. Unknown/malformed or
// excessively many boxes are never classified as fast-start.
async function fastStart(path: string, size: number): Promise<boolean> {
  const file = await open(path, 'r')
  try {
    let offset = 0, firstMedia = Infinity
    const header = Buffer.alloc(16)
    for (let boxes = 0; boxes < 10000 && offset + 8 <= size; boxes++) {
      const { bytesRead } = await file.read(header, 0, 8, offset)
      if (bytesRead !== 8) return false
      let length = header.readUInt32BE(0)
      const type = header.toString('ascii', 4, 8)
      let headerSize = 8
      if (length === 1) {
        if (offset + 16 > size || (await file.read(header, 8, 8, offset + 8)).bytesRead !== 8) return false
        const large = header.readBigUInt64BE(8)
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) return false
        length = Number(large); headerSize = 16
      } else if (length === 0) length = size - offset
      if (length < headerSize || offset + length > size) return false
      if (type === 'mdat') firstMedia = Math.min(firstMedia, offset)
      if (type === 'moov') return offset < firstMedia
      offset += length
    }
    return false
  } finally { await file.close() }
}

async function nonempty(path: string): Promise<number> {
  const info = await lstat(path)
  if (!info.isFile() || info.size <= 0) throw new Error('missing video rendition artifact')
  return info.size
}

async function poster(input: string, path: string, source: Source, signal: AbortSignal): Promise<void> {
  const seek = Math.min(1, source.duration / 10).toFixed(3)
  // WebP does not carry video sample-aspect-ratio metadata. Convert to square
  // pixels while bounding both dimensions, without enlarging either axis.
  const sar = 'if(gt(sar,0),sar,1)'
  const factor = `min(1,min(1280/max(iw*${sar},ih),1/${sar}))`
  const scale = `scale=w='max(2,trunc(iw*${sar}*${factor}/2)*2)':h='max(2,trunc(ih*${factor}/2)*2)',setsar=1`
  const render = (time: string) => runVideoTool('ffmpeg', ['-nostdin', '-y', '-v', 'error', '-filter_threads', '1',
    ...videoInputOptions(input), '-ss', time, '-map', `0:${streamIndex(source.video)}`, '-frames:v', '1', '-vf', scale,
    '-map_metadata', '-1', '-c:v', 'libwebp', '-threads:v', '1', '-quality', '80', '-f', 'image2', path], signal, PROBE_TIMEOUT)
  const first = await render(seek)
  // A one-frame clip can have no frame at the preferred timestamp.
  const made = first.code === 0 && await nonempty(path).then(() => true, () => false)
  if (!made) {
    await rm(path, { force: true })
    if ((await render('0')).code !== 0) throw new Error('video poster failed')
  }
  await nonempty(path)
  const header = Buffer.alloc(12), file = await open(path, 'r')
  try {
    if ((await file.read(header, 0, 12, 0)).bytesRead !== 12 || header.toString('ascii', 0, 4) !== 'RIFF' ||
        header.toString('ascii', 8, 12) !== 'WEBP') throw new Error('invalid video poster')
  } finally { await file.close() }
  await chmod(path, 0o600)
}

async function remux(input: string, path: string, source: Source, signal: AbortSignal): Promise<void> {
  const maps = ['-map', `0:${streamIndex(source.video)}`, ...(source.audio ? ['-map', `0:${streamIndex(source.audio)}`] : [])]
  const result = await runVideoTool('ffmpeg', ['-nostdin', '-y', '-v', 'error', ...videoInputOptions(input), ...maps,
    '-map_metadata', '-1', '-map_chapters', '-1', '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', path], signal, ENCODE_TIMEOUT)
  if (result.code !== 0) throw new Error('video remux failed')
  const size = await nonempty(path)
  const after = sourceInfo(await probe(path, signal), size)
  if (!after.compatible || !after.mp4 || !await fastStart(path, size) ||
      Math.abs(after.duration - source.duration) > Math.max(1, source.duration * 0.02) || !!after.audio !== !!source.audio) {
    throw new Error('invalid video remux')
  }
  await chmod(path, 0o600)
}

async function encodeVariant(input: string, dir: string, height: number, source: Source, gpu: boolean, signal: AbortSignal): Promise<boolean> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const bitrate = tierBitrate(height)
  const scale = `scale=w='max(2,trunc(iw*min(1,${height}/ih)/2)*2)':h='max(2,trunc(ih*min(1,${height}/ih)/2)*2)'`
  const args = ['-nostdin', '-y', '-v', 'error', '-filter_threads', '1', '-filter_complex_threads', '1',
    ...videoInputOptions(input), '-map', `0:${streamIndex(source.video)}`,
    ...(source.audio ? ['-map', `0:${streamIndex(source.audio)}`] : []),
    '-map_metadata', '-1', '-map_chapters', '-1', '-vf', scale, '-pix_fmt', 'yuv420p',
    '-c:v', gpu ? 'h264_nvenc' : 'libx264', '-preset', gpu ? 'p4' : 'veryfast', '-threads:v', '2',
    '-profile:v', 'high', '-b:v', String(bitrate), '-maxrate', String(Math.ceil(bitrate * 1.2)), '-bufsize', String(bitrate * 2),
    '-g', String(Math.ceil(source.fps * 4)), '-sc_threshold', '0', '-flags', '+cgop',
    '-force_key_frames', 'expr:gte(t,n_forced*4)', ...(gpu ? ['-forced-idr', '1'] : ['-x264-params', 'open-gop=0:scenecut=0']),
    ...(source.audio ? ['-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000', '-threads:a', '1'] : ['-an']),
    '-fps_mode', 'passthrough', '-t', (source.duration + 0.5).toFixed(3), '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod',
    '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4', '-hls_flags', 'independent_segments',
    '-start_number', '1', '-hls_segment_filename', join(dir, 'segment-%04d.m4s'), join(dir, 'playlist.m3u8')]
  return (await runVideoTool('ffmpeg', args, signal, ENCODE_TIMEOUT)).code === 0
}

async function validateVariant(dir: string, height: number, source: Source, signal: AbortSignal): Promise<Variant> {
  const path = join(dir, 'playlist.m3u8')
  if (await nonempty(path) > MAX_REPORT) throw new Error('invalid HLS playlist')
  const text = await readFile(path, 'utf8')
  if (!text.startsWith('#EXTM3U\n') || !text.includes('#EXT-X-ENDLIST') ||
      !text.includes('#EXT-X-MAP:URI="init.mp4"')) throw new Error('invalid HLS playlist')
  const initSize = await nonempty(join(dir, 'init.mp4'))
  const durations: number[] = [], segments: string[] = []
  let pending: number | undefined, peak = 0, bytes = 0
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('#EXTINF:')) {
      if (pending !== undefined) throw new Error('invalid HLS duration')
      pending = number(line.slice(8).split(',')[0])
      if (!Number.isFinite(pending) || pending <= 0) throw new Error('invalid HLS duration')
    } else if (line && !line.startsWith('#')) {
      if (pending === undefined || !/^segment-\d{4,}\.m4s$/.test(line) || segments.includes(line)) throw new Error('invalid HLS segment')
      const size = await nonempty(join(dir, line))
      durations.push(pending); segments.push(line); bytes += size
      peak = Math.max(peak, (size + initSize) * 8 / pending)
      pending = undefined
    } else if (line.includes('URI=') && line !== '#EXT-X-MAP:URI="init.mp4"') throw new Error('unexpected HLS resource')
  }
  if (pending !== undefined || !segments.length || (await readdir(dir)).some(name =>
    name !== 'playlist.m3u8' && name !== 'init.mp4' && !segments.includes(name))) throw new Error('invalid HLS resources')
  const total = durations.reduce((sum, n) => sum + n, 0)
  if (Math.abs(total - source.duration) > Math.max(1, source.duration * 0.02)) throw new Error('invalid HLS duration')
  const report = await probe(join(dir, 'playlist.m3u8'), signal, true)
  const streams = report.streams ?? []
  const video = streams.find(s => s.codec_type === 'video'), audio = streams.find(s => s.codec_type === 'audio')
  const width = number(video?.width), actualHeight = number(video?.height)
  if (!video || video.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p' ||
      !Number.isInteger(width) || !Number.isInteger(actualHeight) || width < 2 || actualHeight < 2 ||
      width > source.width || actualHeight > source.height || actualHeight > height ||
      (!!audio !== !!source.audio) || (audio && (audio.codec_name !== 'aac' || audio.profile !== 'LC'))) throw new Error('invalid HLS tracks')
  // AVCDecoderConfigurationRecord begins with 01, profile, compatibility,
  // level. Derive CODECS from the actual encoder output, not assumed levels.
  const dump = typeof video.extradata === 'string' ? video.extradata : ''
  const avc = /(?:^|\n)00000000:\s*01([0-9a-f]{2})\s+([0-9a-f]{4})/i.exec(dump)
  const codecs = avc && video.codec_tag_string === 'avc1'
    ? `avc1.${(avc[1] + avc[2]).toLowerCase()}${audio ? ',mp4a.40.2' : ''}` : undefined
  return { height, width, actualHeight, durations, bandwidth: Math.ceil(peak * 1.1),
    average: Math.ceil((bytes + initSize) * 8 / total), codecs }
}

async function makeHls(input: string, dir: string, source: Source, signal: AbortSignal): Promise<void> {
  await mkdir(dir, { mode: 0o700 })
  let gpu = process.env.RENDITION_GPU?.toLowerCase() === 'nvenc'
  const variants: Variant[] = []
  for (const height of tiers(source.height)) {
    aborted(signal)
    const variantDir = join(dir, `${height}p`)
    if (gpu) {
      const encoded = await encodeVariant(input, variantDir, height, source, true, signal)
      if (encoded) {
        try {
          variants.push(await validateVariant(variantDir, height, source, signal))
          continue
        } catch (error) {
          if (signal.aborted) throw error
        }
      }
      // A missing device/driver/encoder or invalid GPU output is normal. Never
      // reuse its partial files, and try the CPU for all subsequent variants.
      await rm(variantDir, { recursive: true, force: true })
      gpu = false
    }
    if (!await encodeVariant(input, variantDir, height, source, false, signal)) throw new Error('video encoding failed')
    variants.push(await validateVariant(variantDir, height, source, signal))
  }
  // Forced 4-second keyframes must land at the same frame in every rendition.
  const reference = variants[0].durations
  for (const variant of variants.slice(1)) {
    if (variant.durations.length !== reference.length) throw new Error('unaligned HLS variants')
    let a = 0, b = 0
    for (let i = 0; i < reference.length; i++) {
      a += reference[i]; b += variant.durations[i]
      if (Math.abs(a - b) > Math.max(0.1, 1.1 / source.fps)) throw new Error('unaligned HLS variants')
    }
  }
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS']
  for (const v of variants) {
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${Math.max(v.bandwidth, v.average)},AVERAGE-BANDWIDTH=${v.average},RESOLUTION=${v.width}x${v.actualHeight}${v.codecs ? `,CODECS="${v.codecs}"` : ''}`,
      `${v.height}p/playlist.m3u8`)
  }
  await writeFile(join(dir, 'master.m3u8'), `${lines.join('\n')}\n`, { flag: 'wx', mode: 0o600 })
}

// Publish without replacing another job's artifacts. The master is moved
// last; the caller must still atomically publish its authorized ready manifest
// after rechecking the remote source version. Roll back only files we created.
async function publishHls(staged: string, dest: string, signal: AbortSignal): Promise<void> {
  await mkdir(dest, { mode: 0o700 })
  try {
    for (const name of await readdir(staged)) {
      if (name === 'master.m3u8') continue
      if (!/^\d+p$/.test(name)) throw new Error('invalid HLS directory')
      for (const file of await readdir(join(staged, name))) {
        aborted(signal)
        await chmod(join(staged, name, file), 0o600)
      }
      // Move whole private directories rather than making a second set of
      // links: a concurrent scratch-space watchdog counts each directory entry.
      await rename(join(staged, name), join(dest, name))
    }
    aborted(signal)
    await rename(join(staged, 'master.m3u8'), join(dest, 'master.m3u8'))
  } catch (error) {
    await rm(dest, { recursive: true, force: true })
    throw error
  }
}

/**
 * Render a private, on-demand video derivative set without modifying input.
 * Direct-compatible short/modest-rate MP4s avoid the ladder; a compatible
 * non-MP4 or tail-moov MP4 gets a fast-start remux. Unsupported codecs, 4K,
 * or >4 Mbps videos over 30 seconds get HLS. Browser-specific failures and
 * repeated views should be scheduled by the caller, not inferred from names.
 */
export async function directFromPrefix(input: string, total: bigint, signal: AbortSignal): Promise<boolean> {
  // Only a complete leading moov can describe the streams without reading the
  // payload. ffprobe computes bit_rate from the truncated file, so recalculate.
  try {
    if (!await fastStart(input, (await lstat(input)).size)) return false
    const source = sourceInfo(await probe(input, signal), Number(total))
    return source.mp4 && source.compatible && Math.max(source.width, source.height) < 3840 &&
      (source.duration <= 30 || Number(total) * 8 / source.duration <= 4_000_000)
  } catch {
    signal.throwIfAborted()
    return false
  }
}

export async function renderVideo(input: string, outputDir: string, signal: AbortSignal): Promise<VideoResult> {
  aborted(signal)
  input = resolve(input); outputDir = resolve(outputDir)
  const inputRelative = relative(outputDir, input)
  if (inputRelative === 'poster.webp' || inputRelative === 'preview.mp4' || inputRelative === 'hls' ||
      inputRelative.startsWith(`hls${sep}`)) throw new Error('video input overlaps rendition output')
  const before = await lstat(input, { bigint: true })
  if (!before.isFile() || before.size <= 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('invalid video input')
  const source = await inspectVideo(input, Number(before.size), signal)
  const needsRemux = source.compatible && (!source.mp4 || !await fastStart(input, Number(before.size)))
  const needsHls = !source.compatible || Math.max(source.width, source.height) >= 3840 ||
    (source.duration > 30 && source.bitrate > 4_000_000)
  // Reject invalid configuration before starting an expensive encode.
  if (needsHls) configuredTiers()
  await mkdir(outputDir, { recursive: true, mode: 0o700 })
  const work = await mkdtemp(join(outputDir, '.video-'))
  let publishedHls = false, publishedPoster = false, publishedRemux = false
  try {
    await poster(input, join(work, 'poster.webp'), source, signal)
    if (needsRemux) await remux(input, join(work, 'preview.mp4'), source, signal)
    if (needsHls) await makeHls(input, join(work, 'hls'), source, signal)
    const after = await lstat(input, { bigint: true })
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new Error('video input changed during rendition')
    aborted(signal)
    if (needsRemux) {
      await link(join(work, 'preview.mp4'), join(outputDir, 'preview.mp4')); publishedRemux = true
      await unlink(join(work, 'preview.mp4'))
    }
    await link(join(work, 'poster.webp'), join(outputDir, 'poster.webp')); publishedPoster = true
    await unlink(join(work, 'poster.webp'))
    if (needsHls) { await publishHls(join(work, 'hls'), join(outputDir, 'hls'), signal); publishedHls = true }
    aborted(signal)
    return { state: needsHls || needsRemux ? 'ready' : 'original', ...(needsHls ? { hls: 'hls/master.m3u8' } : {}),
      ...(needsRemux ? { remux: 'preview.mp4' } : {}), poster: 'poster.webp' }
  } catch (error) {
    if (publishedHls) await rm(join(outputDir, 'hls'), { recursive: true, force: true })
    if (publishedPoster) await unlink(join(outputDir, 'poster.webp')).catch(() => {})
    if (publishedRemux) await unlink(join(outputDir, 'preview.mp4')).catch(() => {})
    throw error
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
