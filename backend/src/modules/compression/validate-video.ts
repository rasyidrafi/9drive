import { maxVideoFrames } from './policy.js'
import { Readable } from 'node:stream'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { Writable } from 'node:stream'
import { check, open, range, transfer, unsafe } from './validate-io.js'
import { inspectMoov, type MovieFacts } from './validate-mp4.js'
import type { Asset } from './validate.js'

const MAX_PROBE = 16 * 1024 * 1024
const MAX_LOG = 256 * 1024
const MAX_PIXELS = 8_294_400

// Restrict demuxers, codecs, protocols, allocation size, decode threads and
// external references. These processes receive bytes through pipes only; no
// paths, URLs, inherited environment, shell, or temp files are used.
const input = [
  '-protocol_whitelist', 'pipe', '-format_whitelist', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0',
  '-max_streams', '4', '-codec_whitelist', 'h264,hevc,mpeg4,aac', '-threads', '1',
  '-max_pixels', String(MAX_PIXELS), '-err_detect', 'explode', '-f', 'mov',
]

interface ProcessResult { stdout: string; stderr: string; hashes: string[] }

async function run(program: 'ffmpeg' | 'ffprobe', args: string[], assets: Asset[], signal: AbortSignal,
  outputLimit: number, consume?: (bytes: Buffer) => void): Promise<ProcessResult> {
  check(signal)
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(program, args, {
      stdio: assets.length === 2 ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
    })
  } catch { unsafe() }
  let overflow = false, failed = false
  let outLength = 0, errLength = 0
  const out: Buffer[] = [], err: Buffer[] = []
  const kill = () => { try { child.kill('SIGKILL') } catch { /* already exited */ } }
  const abort = () => kill()
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  child.once('error', () => { failed = true; kill() })
  child.stdin!.on('error', () => { failed = true; kill() })
  if (assets.length === 2) child.stdio[3]!.on('error', () => { failed = true; kill() })
  child.stdout!.on('error', () => { failed = true; kill() })
  child.stderr!.on('error', () => { failed = true; kill() })
  child.stdout!.on('data', (chunk: Buffer) => {
    outLength += chunk.length
    if (outLength > outputLimit) { overflow = true; kill() }
    else if (consume) { try { consume(chunk) } catch { failed = true; kill() } }
    else out.push(chunk)
  })
  child.stderr!.on('data', (chunk: Buffer) => {
    errLength += chunk.length
    if (errLength > MAX_LOG) { overflow = true; kill() } else err.push(chunk)
  })
  const closed = new Promise<number | null>(resolve => child.once('close', code => resolve(code)))
  const destinations = [child.stdin!, child.stdio[3] as Writable | undefined]
  const feeds = assets.map((asset, i) => transfer(asset, destinations[i]!, signal).catch(error => { kill(); throw error }))
  const results = await Promise.allSettled([...feeds, closed])
  signal.removeEventListener('abort', abort)
  check(signal)
  if (failed || overflow || results.some(result => result.status === 'rejected')) unsafe()
  const exit = results[results.length - 1]
  if (exit.status !== 'fulfilled' || exit.value !== 0) unsafe()
  return {
    stdout: consume ? '' : Buffer.concat(out, outLength).toString('utf8'),
    stderr: Buffer.concat(err, errLength).toString('utf8'),
    hashes: results.slice(0, -1).map(result => (result as PromiseFulfilledResult<string>).value),
  }
}

// Require a fast-start output. Accept a source with trailing metadata by
// moving its bounded header in a read-only view, never buffering the video.
// Check the complete outer box layout,
// including trailing bytes; ffprobe then parses/decodes the internal structure.
async function container(asset: Asset, signal: AbortSignal, original = false) {
  let dataStart = 0n, dataEnd = 0n, payload = 0n
  let view = asset
  let pos = 0n, boxes = 0, ftyp = false, moov = false, mdat = false
  let facts: MovieFacts | undefined
  while (pos < asset.size) {
    if (++boxes > 32 || pos + 8n > asset.size) unsafe()
    const header = await range(asset, pos, pos + 7n, signal)
    let size = BigInt(header.readUInt32BE(0))
    const type = header.toString('ascii', 4, 8)
    let headerSize = 8n
    if (size === 1n) {
      if (pos + 16n > asset.size) unsafe()
      size = (await range(asset, pos + 8n, pos + 15n, signal)).readBigUInt64BE()
      headerSize = 16n
      if (size < 16n) unsafe()
    } else if (size < 8n) unsafe() // zero-sized boxes are ambiguous in streams
    if (pos + size > asset.size) unsafe()
    if (type === 'ftyp') {
      if (ftyp || pos !== 0n || size < headerSize + 8n || size > 1024n) unsafe()
      const brand = (await range(asset, pos + headerSize, pos + headerSize + 3n, signal)).toString('ascii')
      if (!['isom', 'iso2', 'mp41', 'mp42', 'avc1'].includes(brand) && !(original && brand === 'qt  ')) unsafe()
      ftyp = true
    } else if (type === 'moov') {
      if (!ftyp || moov || (mdat && !original) || size <= headerSize || size - headerSize > 8n * 1024n * 1024n) unsafe()
      const box = await range(asset, pos, pos + size - 1n, signal)
      facts = inspectMoov(box.subarray(Number(headerSize)), mdat ? { start: payload, end: dataEnd, delta: size } : undefined)
      if (mdat) {
        const before = pos, after = pos + size
        view = { ...asset, open: async (first, last) => {
          if (first !== 0n || last !== asset.size - 1n) unsafe()
          return Readable.from((async function* () {
            yield* await open(asset, 0n, dataStart - 1n, signal)
            yield box
            yield* await open(asset, dataStart, before - 1n, signal)
            if (after < asset.size) yield* await open(asset, after, asset.size - 1n, signal)
          })())
        } }
      }
      moov = true
    }
    else if (type === 'mdat') {
      if (!ftyp || (!original && !moov) || mdat || size <= headerSize) unsafe()
      dataStart = pos; dataEnd = pos + size; payload = pos + headerSize
      mdat = true
    }
    else if (type !== 'free' && type !== 'skip' && type !== 'wide') unsafe()
    pos += size
  }
  if (!ftyp || !moov || !mdat || !facts) unsafe()
  return { facts, view }
}

type Item = Record<string, any>
interface Probe { video: Item; audio?: Item; frames: Item[]; packets: Item[]; format: Item; hash: string }
const entries = 'stream=index,codec_name,codec_type,profile,width,height,pix_fmt,color_range,color_space,color_transfer,color_primaries,field_order,nb_frames,time_base,start_time,duration,sample_rate,channels,channel_layout,extradata_hash,bits_per_raw_sample,sample_aspect_ratio:stream_tags:stream_disposition:stream_side_data:format=duration,start_time:format_tags:chapter:frame=media_type,stream_index,best_effort_timestamp_time,duration_time,nb_samples,width,height,pix_fmt:frame_side_data:packet=stream_index,pts_time,duration_time,data_hash:packet_side_data'
const numeric = (value: unknown): number => {
  if (typeof value !== 'string' && typeof value !== 'number') unsafe()
  const result = Number(value)
  if (!Number.isFinite(result)) unsafe()
  return result
}
const near = (a: unknown, b: unknown, tolerance = 0.001) => Math.abs(numeric(a) - numeric(b)) <= tolerance

async function probe(asset: Asset, structure: MovieFacts, signal: AbortSignal): Promise<Probe> {
  const result = await run('ffprobe', [
    '-hide_banner', '-v', 'error', '-max_alloc', '67108864', ...input,
    '-show_streams', '-show_format', '-show_chapters', '-show_packets', '-show_frames', '-show_data_hash', 'sha256',
    '-show_entries', entries, '-of', 'json', '-i', 'pipe:0',
  ], [asset], signal, MAX_PROBE)
  if (result.stderr.trim()) unsafe()
  let data: Item
  try { data = JSON.parse(result.stdout) } catch { unsafe() }
  if (!Array.isArray(data.streams) || data.streams.length < 1 || data.streams.length > 2 || data.streams.length !== structure.tracks ||
      !Array.isArray(data.chapters) || data.chapters.length || !data.format || !Array.isArray(data.packets_and_frames)) unsafe()
  for (const [key, value] of Object.entries(structure.tags)) {
    if (key !== 'encoder' && data.format.tags?.[key] !== value) unsafe()
  }
  const videos = data.streams.filter((item: Item) => item.codec_type === 'video')
  const audios = data.streams.filter((item: Item) => item.codec_type === 'audio')
  if (videos.length !== 1 || audios.length > 1 || videos.length + audios.length !== data.streams.length) unsafe()
  const video = videos[0], audio = audios[0]
  if (video.codec_name !== 'h264' ||
      video.pix_fmt !== 'yuv420p' || !Number.isInteger(video.width) || !Number.isInteger(video.height) ||
      video.width <= 0 || video.height <= 0 || video.width * video.height > MAX_PIXELS ||
      !['progressive', 'unknown', undefined].includes(video.field_order) || (video.bits_per_raw_sample && video.bits_per_raw_sample !== '8') ||
      video.side_data_list?.length) unsafe()
  for (const key of ['color_range', 'color_space', 'color_transfer', 'color_primaries']) {
    if (video[key] && !['unknown', 'unspecified', 'tv', 'bt709'].includes(video[key])) unsafe()
  }
  if (video.sample_aspect_ratio && video.sample_aspect_ratio !== '1:1') unsafe()
  if (audio && (audio.codec_name !== 'aac' || ![1, 2].includes(audio.channels) ||
      ![44100, 48000].includes(numeric(audio.sample_rate)) || audio.side_data_list?.length)) unsafe()
  const frames = data.packets_and_frames.filter((item: Item) => item.type === 'frame' && item.stream_index === video.index)
  const packets = audio ? data.packets_and_frames.filter((item: Item) => item.type === 'packet' && item.stream_index === audio.index) : []
  if (!frames.length || frames.length > maxVideoFrames || (audio && (!packets.length || packets.length > maxVideoFrames * 4))) unsafe()
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]
    if (frame.media_type !== 'video' || frame.width !== video.width || frame.height !== video.height || frame.pix_fmt !== video.pix_fmt) unsafe()
    numeric(frame.best_effort_timestamp_time); numeric(frame.duration_time)
    if (frame.side_data_list?.some((side: Item) => i !== 0 || side.side_data_type !== 'H.26[45] User Data Unregistered SEI message')) unsafe()
  }
  for (const packet of packets) {
    if (typeof packet.data_hash !== 'string' || !/^SHA256:[0-9a-f]{64}$/.test(packet.data_hash)) unsafe()
    numeric(packet.pts_time); numeric(packet.duration_time)
  }
  return { video, audio, frames, packets, format: data.format, hash: result.hashes[0] }
}

function tags(item: Item): string {
  const ignored = new Set(['encoder', 'major_brand', 'minor_version', 'compatible_brands'])
  return JSON.stringify(Object.entries(item.tags ?? {}).filter(([key]) => !ignored.has(key)).sort(([a], [b]) => a.localeCompare(b)))
}

function compare(a: Probe, b: Probe): void {
  if (a.frames.length !== b.frames.length || !!a.audio !== !!b.audio || a.video.width !== b.video.width || a.video.height !== b.video.height ||
      tags(a.video) !== tags(b.video) || tags(a.format) !== tags(b.format) ||
      JSON.stringify(a.video.disposition) !== JSON.stringify(b.video.disposition) ||
      !near(a.format.start_time, b.format.start_time) || !near(a.format.duration, b.format.duration) ||
      !near(a.video.start_time, b.video.start_time) || !near(a.video.duration, b.video.duration)) unsafe()
  for (const key of ['color_range', 'color_space', 'color_transfer', 'color_primaries']) {
    if ((a.video[key] ?? 'unknown') !== (b.video[key] ?? 'unknown')) unsafe()
  }
  for (let i = 0; i < a.frames.length; i++) {
    if (!near(a.frames[i].best_effort_timestamp_time, b.frames[i].best_effort_timestamp_time) ||
        !near(a.frames[i].duration_time, b.frames[i].duration_time)) unsafe()
    if (i && numeric(a.frames[i].best_effort_timestamp_time) <= numeric(a.frames[i - 1].best_effort_timestamp_time)) unsafe()
  }
  if (a.audio && b.audio) {
    if (a.audio.channels !== b.audio.channels || a.audio.sample_rate !== b.audio.sample_rate || a.audio.profile !== b.audio.profile ||
        typeof a.audio.extradata_hash !== 'string' || a.audio.extradata_hash !== b.audio.extradata_hash ||
        a.audio.channel_layout !== b.audio.channel_layout || tags(a.audio) !== tags(b.audio) ||
        JSON.stringify(a.audio.disposition) !== JSON.stringify(b.audio.disposition) ||
        !near(a.audio.start_time, b.audio.start_time) || !near(a.audio.duration, b.audio.duration) || a.packets.length !== b.packets.length) unsafe()
    // AAC must be copied, not merely present: every packet and its presentation
    // timing/priming must match. This also rejects lossy audio re-encodes.
    for (let i = 0; i < a.packets.length; i++) {
      const x = a.packets[i], y = b.packets[i]
      if (x.data_hash !== y.data_hash || !near(x.pts_time, y.pts_time) || !near(x.duration_time, y.duration_time) ||
          JSON.stringify(x.side_data_list ?? []) !== JSON.stringify(y.side_data_list ?? [])) unsafe()
    }
  }
}

// Do not trust ffprobe's generic "unregistered SEI" label: inspect the actual
// NALs independently. Only x264's encoder-identification UUID is supported;
// captions, HDR, other user data and auxiliary NAL types fail closed.
async function nals(asset: Asset, expected: string, signal: AbortSignal): Promise<string[]> {
  const marker = Buffer.from([0, 0, 1])
  let tail = Buffer.alloc(0), current: Buffer[] | undefined, size = 0, count = 0
  const hashes: string[] = []
  const append = (data: Buffer) => {
    if (!current || !data.length) return
    size += data.length
    if (size > 1024 * 1024) unsafe()
    current.push(Buffer.from(data))
  }
  const finish = () => {
    if (!current) return
    let sei = Buffer.concat(current, size)
    while (sei.length && sei[sei.length - 1] === 0) sei = sei.subarray(0, sei.length - 1)
    if (!sei.length || (sei[0] & 31) !== 6) unsafe()
    const bytes: number[] = []
    let zero = 0
    for (let i = 1; i < sei.length; i++) {
      const value = sei[i]
      if (zero >= 2 && value === 3) {
        if (i + 1 >= sei.length || sei[i + 1] > 3) unsafe()
        zero = 0; continue
      }
      bytes.push(value); zero = value === 0 ? zero + 1 : 0
    }
    const rbsp = Buffer.from(bytes)
    let at = 0
    while (at < rbsp.length && !(at === rbsp.length - 1 && rbsp[at] === 0x80)) {
      let type = 0, length = 0
      while (at < rbsp.length && rbsp[at] === 255) { type += 255; at++ }
      if (at >= rbsp.length) unsafe()
      type += rbsp[at++]
      while (at < rbsp.length && rbsp[at] === 255) { length += 255; at++ }
      if (at >= rbsp.length) unsafe()
      length += rbsp[at++]
      if (type !== 5 || length < 16 || at + length > rbsp.length) unsafe()
      const payload = rbsp.subarray(at, at + length)
      if (payload.subarray(0, 16).toString('hex') !== 'dc45e9bde6d948b7962cd820d923eeef' ||
          !payload.subarray(16).toString('latin1').startsWith('x264 - core ')) unsafe()
      hashes.push(createHash('sha256').update(payload).digest('hex'))
      if (hashes.length > 2) unsafe()
      at += length
    }
    if (at !== rbsp.length - 1 || rbsp[at] !== 0x80) unsafe()
    current = undefined; size = 0
  }
  const result = await run('ffmpeg', [
    '-hide_banner', '-nostdin', '-v', 'error', '-xerror', '-max_alloc', '67108864', ...input, '-i', 'pipe:0',
    '-map', '0:v:0', '-c:v', 'copy', '-bsf:v', 'h264_mp4toannexb', '-f', 'h264', 'pipe:1',
  ], [asset], signal, Number(asset.size * 2n + 1024n * 1024n), part => {
    const bytes = Buffer.concat([tail, part])
    let from = 0, pos: number
    while ((pos = bytes.indexOf(marker, from)) >= 0 && pos + 3 < bytes.length) {
      append(bytes.subarray(from, pos)); finish()
      const kind = bytes[pos + 3] & 31
      if (++count > 2_000_000 || ![1, 5, 6, 7, 8, 9, 12].includes(kind)) unsafe()
      if (kind === 6) { current = [Buffer.from([bytes[pos + 3]])]; size = 1 }
      from = pos + 4
    }
    const keep = Math.max(from, bytes.length - 3)
    append(bytes.subarray(from, keep))
    tail = Buffer.from(bytes.subarray(keep))
  })
  append(tail); finish()
  if (!count || result.stderr.trim() || result.hashes[0] !== expected) unsafe()
  return hashes
}

export async function validateVideo(source: Asset, output: Asset, expectedHash: string, signal: AbortSignal): Promise<void> {
  const { facts: sourceStructure, view } = await container(source, signal, true)
  source = view
  const { facts: outputStructure } = await container(output, signal)
  const a = await probe(source, sourceStructure, signal)
  const b = await probe(output, outputStructure, signal)
  if (b.hash !== expectedHash) unsafe()
  compare(a, b)
  const sourceSei = await nals(source, a.hash, signal), outputSei = await nals(output, b.hash, signal)
  if (sourceSei.length > 1 || outputSei.length > sourceSei.length + 1 ||
      sourceSei.some(hash => !outputSei.includes(hash)) ||
      (a.frames[0].side_data_list?.length ?? 0) !== sourceSei.length ||
      (b.frames[0].side_data_list?.length ?? 0) !== outputSei.length) unsafe()
  // Compare every decoded video frame, not just headers or a thumbnail. The
  // second full-stream hashes fence mutations between probing and comparison.
  const result = await run('ffmpeg', [
    '-hide_banner', '-nostdin', '-nostats', '-v', 'error', '-xerror', '-max_alloc', '67108864',
    '-filter_threads', '1', '-filter_complex_threads', '1', ...input, '-i', 'pipe:0', ...input, '-i', 'pipe:3',
    '-filter_complex', '[0:v:0]setpts=PTS-STARTPTS[v0];[1:v:0]setpts=PTS-STARTPTS[v1];[v0][v1]ssim=stats_file=-:shortest=1:repeatlast=0[v]',
    '-map', '[v]', '-f', 'null', '-',
  ], [source, output], signal, 4 * 1024 * 1024)
  if (result.stderr.trim() || result.hashes[0] !== a.hash || result.hashes[1] !== b.hash) unsafe()
  const lines = result.stdout.trim().split('\n')
  if (lines.length !== a.frames.length) unsafe()
  let total = 0
  for (let i = 0; i < lines.length; i++) {
    const match = /^n:(\d+) .*\bAll:([0-9.]+)(?:\s|$)/.exec(lines[i])
    if (!match || Number(match[1]) !== i + 1) unsafe()
    const score = Number(match[2])
    if (!Number.isFinite(score) || score < 0.90 || score > 1.000001) unsafe()
    total += score
  }
  if (total / lines.length < 0.96) unsafe()
}
