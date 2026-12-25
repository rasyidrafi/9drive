import { MAX_INPUT_PIXELS } from './still.js'
import { maxImageBytes, maxDecodedPixels, maxAnimationFrames, planTimeline, previewEdge, type DisplayTime } from './timeline.js'
import { spawn } from 'node:child_process'
import { crc32, inflateSync } from 'node:zlib'
import sharp from 'sharp'
import type { Frame } from './types.js'

// Timed PNG and AVIF are deliberately separate from GIF/WebP: neither their
// container metadata nor their decoder's compositing rules are interchangeable.
const MAX_BOXES = 10_000
const MAX_ALLOC = 64 * 1024 * 1024
const MAX_PROBE_OUTPUT = 256 * 1024
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')

interface Plan {
  width: number
  height: number
  orientation: number
  frames: DisplayTime[]
  duration: number
  stream: number
  alphaStream?: number
  pngColours?: Buffer[]
}

function invalid(): never { throw new Error('invalid or unsupported image sequence') }
function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('image sequence aborted')
}

function dimensions(width: number, height: number): void {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
      width > MAX_INPUT_PIXELS || height > MAX_INPUT_PIXELS || width * height > MAX_INPUT_PIXELS) invalid()
}

// libavcodec may validate aligned buffer dimensions rather than the visible
// canvas (notably its PNG decoder). Charge the aligned footprint as well.
function decoderPixels(width: number, height: number): number {
  return Math.min(MAX_INPUT_PIXELS, Math.ceil(width / 64) * 64 * Math.ceil(height / 64) * 64)
}

// PNG eXIf stores a TIFF IFD. Only read the orientation tag, with every
// offset checked; all other EXIF data is irrelevant to the poster.
function exifOrientation(data: Buffer): number {
  if (data.length >= 6 && data.subarray(0, 6).equals(Buffer.from('457869660000', 'hex'))) data = data.subarray(6)
  if (data.length < 8) return invalid()
  const le = data.toString('ascii', 0, 2) === 'II'
  if (!le && data.toString('ascii', 0, 2) !== 'MM') return invalid()
  const u16 = (at: number) => le ? data.readUInt16LE(at) : data.readUInt16BE(at)
  const u32 = (at: number) => le ? data.readUInt32LE(at) : data.readUInt32BE(at)
  if (u16(2) !== 42) return invalid()
  const offset = u32(4)
  if (offset > data.length - 2) return invalid()
  const count = u16(offset)
  if (count > 4096 || offset + 2 + count * 12 > data.length) return invalid()
  for (let i = 0; i < count; i++) {
    const at = offset + 2 + i * 12
    if (u16(at) !== 0x112) continue
    if (u16(at + 2) !== 3 || u32(at + 4) !== 1) return invalid()
    const value = u16(at + 8)
    if (value < 1 || value > 8) return invalid()
    return value
  }
  return 1
}

interface PngChunk { type: string; start: number; data: number; length: number; end: number }

function pngPlan(input: Buffer): Plan | null {
  if (input.length < 8 || !input.subarray(0, 8).equals(PNG_SIGNATURE)) return invalid()
  const chunks: PngChunk[] = []
  let at = 8
  let marker = false
  while (at + 12 <= input.length && chunks.length < MAX_BOXES) {
    const length = input.readUInt32BE(at)
    const type = input.toString('ascii', at + 4, at + 8)
    if (type === 'acTL') marker = true
    const end = at + 12 + length
    if (end > input.length) {
      if (marker) invalid()
      return null
    }
    chunks.push({ type, start: at, data: at + 8, length, end })
    at = end
    if (type === 'IEND') break
  }
  // Static PNG remains on the existing single-frame path.
  if (!marker) return null
  if (at !== input.length || chunks.length >= MAX_BOXES || chunks[0]?.type !== 'IHDR' ||
      chunks[0].length !== 13 || chunks.at(-1)?.type !== 'IEND' || chunks.at(-1)?.length !== 0) invalid()
  const width = input.readUInt32BE(chunks[0].data)
  const height = input.readUInt32BE(chunks[0].data + 4)
  dimensions(width, height)
  let advertised = 0
  let expectedSequence = 0
  let seenIDAT = false
  let seenFDAT = false
  let currentData = 0
  let firstUsesIDAT = false
  let orientation = 1
  let seenExif = false
  let total = 0
  const frames: DisplayTime[] = []
  const colours: Buffer[] = []
  const seenColours = new Set<string>()
  for (const chunk of chunks) {
    if (crc32(input.subarray(chunk.start + 4, chunk.end - 4)) !== input.readUInt32BE(chunk.end - 4)) invalid()
    const { type, data, length } = chunk
    if (type === 'acTL') {
      if (advertised || seenIDAT || length !== 8) invalid()
      advertised = input.readUInt32BE(data)
      if (advertised < 1 || advertised > MAX_BOXES) invalid()
    } else if (type === 'fcTL') {
      if (!advertised || length !== 26 || (frames.length && !currentData) ||
          input.readUInt32BE(data) !== expectedSequence++) invalid()
      const w = input.readUInt32BE(data + 4), h = input.readUInt32BE(data + 8)
      const x = input.readUInt32BE(data + 12), y = input.readUInt32BE(data + 16)
      if (!w || !h || x + w > width || y + h > height || input[data + 24] > 2 || input[data + 25] > 1) invalid()
      if (!frames.length && !seenIDAT) {
        firstUsesIDAT = true
        if (w !== width || h !== height || x || y) invalid()
      }
      const numerator = input.readUInt16BE(data + 20)
      const denominator = input.readUInt16BE(data + 22) || 100 // APNG specification
      // A zero delay is otherwise decoder-dependent; use 100 ms consistently.
      const duration = numerator ? numerator / denominator : 0.1
      frames.push({ start: total, duration })
      total += duration
      currentData = 0
    } else if (type === 'IDAT') {
      if (!advertised || seenFDAT || (frames.length > 1) || (frames.length === 1 && !firstUsesIDAT)) invalid()
      seenIDAT = true
      if (frames.length) currentData += length
    } else if (type === 'fdAT') {
      if (!seenIDAT || !frames.length || (firstUsesIDAT && frames.length === 1) || length < 4 ||
          input.readUInt32BE(data) !== expectedSequence++) invalid()
      seenFDAT = true
      currentData += length - 4
    } else if (type === 'eXIf') {
      if (seenExif) invalid()
      seenExif = true
      orientation = exifOrientation(input.subarray(data, data + length))
    } else if (['iCCP', 'sRGB', 'gAMA', 'cHRM'].includes(type)) {
      if (seenIDAT || seenColours.has(type) || length > 1024 * 1024) invalid()
      seenColours.add(type)
      if (type === 'iCCP') {
        const nameEnd = input.indexOf(0, data)
        if (nameEnd < data + 1 || nameEnd > data + Math.min(79, length - 2) || input[nameEnd + 1] !== 0) invalid()
        try { inflateSync(input.subarray(nameEnd + 2, data + length), { maxOutputLength: 4 * 1024 * 1024 }) } catch { invalid() }
      }
      colours.push(input.subarray(chunk.start, chunk.end))
    }
  }
  if (!seenIDAT || !currentData || advertised !== frames.length || !Number.isFinite(total) || total <= 0) invalid()
  return { width, height, orientation, frames, duration: total, stream: 0, pngColours: colours }
}

interface Box { type: string; data: number; end: number }
function boxes(input: Buffer, start: number, end: number): Box[] {
  const result: Box[] = []
  while (start < end) {
    if (result.length >= MAX_BOXES || end - start < 8) invalid()
    let size = input.readUInt32BE(start)
    let header = 8
    if (size === 1) {
      if (end - start < 16) invalid()
      const large = input.readBigUInt64BE(start + 8)
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) invalid()
      size = Number(large)
      header = 16
    } else if (size === 0) size = end - start
    if (size < header || size > end - start) invalid()
    result.push({ type: input.toString('ascii', start + 4, start + 8), data: start + header, end: start + size })
    start += size
  }
  return result
}

function only(list: Box[], type: string): Box {
  const matching = list.filter(box => box.type === type)
  if (matching.length !== 1) invalid()
  return matching[0]
}

function checkAvifColour(input: Buffer, list: Box[]): void {
  // FFmpeg's AV1 decode does not apply ICC or convert gamut/transfer to sRGB.
  // Do not silently score or publish RGB in a known different colour space.
  for (const box of list.filter(part => part.type === 'colr')) {
    if (box.end - box.data < 4) invalid()
    const type = input.toString('ascii', box.data, box.data + 4)
    if (type === 'prof' || type === 'rICC') invalid()
    if (type === 'nclx') {
      if (box.end - box.data < 11) invalid()
      const primaries = input.readUInt16BE(box.data + 4)
      const transfer = input.readUInt16BE(box.data + 6)
      // CICP 2 means unspecified; untagged material uses the usual sRGB
      // interpretation. Other explicit gamuts/transfers need a colour manager.
      if (![1, 2].includes(primaries) || ![2, 13].includes(transfer)) invalid()
    }
  }
}

interface AvifTrack { id: number; count: number; width: number; height: number; alphaId?: number }
function avifTrack(input: Buffer): AvifTrack | null {
  if (input.length < 16 || input.toString('ascii', 4, 8) !== 'ftyp') return invalid()
  const size = input.readUInt32BE(0)
  if (size < 16 || size > input.length || size % 4) invalid()
  const major = input.toString('ascii', 8, 12)
  if (major !== 'avif' && major !== 'avis') invalid()
  const brands = new Set<string>([major])
  for (let i = 16; i < size; i += 4) brands.add(input.toString('ascii', i, i + 4))
  if (!brands.has('avis')) return null

  const root = boxes(input, 0, input.length)
  for (const meta of root.filter(box => box.type === 'meta')) {
    if (meta.end - meta.data < 4) invalid()
    for (const iprp of boxes(input, meta.data + 4, meta.end).filter(box => box.type === 'iprp')) {
      for (const ipco of boxes(input, iprp.data, iprp.end).filter(box => box.type === 'ipco')) {
        checkAvifColour(input, boxes(input, ipco.data, ipco.end))
      }
    }
  }
  const moov = only(root, 'moov')
  const tracks = boxes(input, moov.data, moov.end).filter(box => box.type === 'trak')
  if (tracks.length < 1 || tracks.length > 2) invalid()
  const parsed = tracks.map(box => {
    const track = boxes(input, box.data, box.end)
    const tkhd = only(track, 'tkhd')
    if (tkhd.end - tkhd.data < 24 || input[tkhd.data] > 1) invalid()
    const idOffset = tkhd.data + (input[tkhd.data] === 1 ? 20 : 12)
    if (idOffset + 4 > tkhd.end) invalid()
    const id = input.readUInt32BE(idOffset)
    if (!id) invalid()
    const refs = track.filter(part => part.type === 'tref')
    if (refs.length > 1) invalid()
    const references = refs.length ? boxes(input, refs[0].data, refs[0].end) : []
    const mdia = only(track, 'mdia')
    const media = boxes(input, mdia.data, mdia.end)
    const hdlr = only(media, 'hdlr')
    if (hdlr.end - hdlr.data < 12) invalid()
    const handler = input.toString('ascii', hdlr.data + 8, hdlr.data + 12)
    const minf = only(media, 'minf')
    const stbl = only(boxes(input, minf.data, minf.end), 'stbl')
    const table = boxes(input, stbl.data, stbl.end)
    const stsd = only(table, 'stsd')
    if (stsd.end - stsd.data < 16 || input.readUInt32BE(stsd.data + 4) !== 1) invalid()
    const entries = boxes(input, stsd.data + 8, stsd.end)
    if (entries.length !== 1) invalid()
    const entry = only(entries, 'av01')
    // VisualSampleEntry has 78 fixed bytes before child property boxes.
    if (entry.end - entry.data < 78) invalid()
    const width = input.readUInt16BE(entry.data + 24)
    const height = input.readUInt16BE(entry.data + 26)
    dimensions(width, height)
    const properties = boxes(input, entry.data + 78, entry.end)
    checkAvifColour(input, properties)
    const aspect = properties.filter(part => part.type === 'pasp')
    if (aspect.length > 1 || (aspect.length && (aspect[0].end - aspect[0].data !== 8 ||
        !input.readUInt32BE(aspect[0].data) || input.readUInt32BE(aspect[0].data) !== input.readUInt32BE(aspect[0].data + 4)))) invalid()
    const aux = properties.filter(part => part.type === 'auxi')
    if (aux.length > 1) invalid()
    const auxType = aux.length && aux[0].end - aux[0].data >= 5
      ? input.toString('ascii', aux[0].data + 4, aux[0].end).replace(/\0$/, '') : ''
    const sizes = table.filter(part => part.type === 'stsz' || part.type === 'stz2')
    if (sizes.length !== 1 || sizes[0].end - sizes[0].data < 12) invalid()
    const count = input.readUInt32BE(sizes[0].data + 8)
    if (!count || count > 1_000_000) invalid()
    return { id, count, width, height, handler, references, auxType }
  })
  const primary = parsed.filter(track => track.handler === 'pict')
  if (primary.length !== 1 || primary[0].references.length || primary[0].auxType) invalid()
  const { id, count } = primary[0]
  let alphaId: number | undefined
  if (parsed.length === 2) {
    const alpha = parsed.find(track => track !== primary[0])!
    const ref = alpha.references[0]
    // Only the explicitly marked, synchronized alpha plane is composited.
    // Depth, other auxiliary images and premultiplied tracks are not colour.
    if (alpha.id === id || alpha.handler !== 'auxv' || alpha.count !== count ||
        alpha.width !== primary[0].width || alpha.height !== primary[0].height ||
        alpha.auxType !== 'urn:mpeg:mpegB:cicp:systems:auxiliary:alpha' ||
        alpha.references.length !== 1 || ref.type !== 'auxl' || ref.end - ref.data !== 4 ||
        input.readUInt32BE(ref.data) !== id) invalid()
    alphaId = alpha.id
  }
  // A single timed sample is not a sequence, even with an avis brand.
  if (count === 1) return null
  return { id, count, width: primary[0].width, height: primary[0].height, alphaId }
}

interface RunResult { data: Buffer; code: number | null; overflow: boolean; unavailable: boolean; timedOut: boolean }

// No file paths, URLs, shell, inherited stdin or stderr. Keep the slot until
// the child has actually exited, including on timeout, abort and overflow.
function run(program: 'ffmpeg' | 'ffprobe', args: string[], input: Buffer, signal: AbortSignal,
  maxOutput: number, milliseconds: number): Promise<RunResult> {
  checkAbort(signal)
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(program, args, { stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' } })
    } catch { return resolve({ data: Buffer.alloc(0), code: null, overflow: false, unavailable: true, timedOut: false }) }
    let length = 0, overflow = false, unavailable = false, timedOut = false
    const chunks: Buffer[] = []
    const kill = () => { child.stdin?.destroy(); try { child.kill('SIGKILL') } catch { /* already exited */ } }
    const onAbort = () => kill()
    const timer = setTimeout(() => { timedOut = true; kill() }, milliseconds)
    timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
    // Abort can race the initial check and listener registration.
    if (signal.aborted) onAbort()
    child.on('error', () => { unavailable = true })
    child.stdin?.on('error', () => { /* expected after early decoder exit */ })
    child.stdout?.on('error', () => { kill() })
    child.stdout?.on('data', (chunk: Buffer) => {
      if (overflow || signal.aborted || timedOut) return
      length += chunk.length
      if (length > maxOutput) { overflow = true; kill(); return }
      chunks.push(chunk)
    })
    child.on('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (signal.aborted) return reject(new Error('image sequence aborted'))
      resolve({ data: Buffer.concat(chunks, Math.min(length, maxOutput)), code, overflow, unavailable, timedOut })
    })
    try { child.stdin?.end(input) } catch { kill() }
  })
}

const commonInput = (maxPixels: number) => [
  '-v', 'error', '-max_alloc', String(MAX_ALLOC), '-protocol_whitelist', 'pipe',
  '-format_whitelist', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0',
  '-max_streams', '16', '-max_probe_packets', '256', '-fpsprobesize', '0', '-analyzeduration', '1',
  '-codec_whitelist', 'av1,libdav1d,libaom-av1', '-threads', '1', '-max_pixels', String(maxPixels), '-f', 'mov',
]

async function avifPlan(input: Buffer, track: AvifTrack, signal: AbortSignal): Promise<Plan | null> {
  const result = await run('ffprobe', [
    ...commonInput(decoderPixels(track.width, track.height)), '-read_intervals', '%+#256', '-show_streams', '-show_packets',
    '-show_entries', 'stream=index,id,codec_name,codec_type,width,height,pix_fmt,color_primaries,color_transfer,nb_frames,time_base,duration:stream_side_data=rotation:packet=stream_index,pts,duration',
    '-of', 'json', '-i', 'pipe:0',
  ], input, signal, MAX_PROBE_OUTPUT, 10_000)
  if (result.unavailable || result.timedOut) return null
  if (result.code !== 0 || result.overflow) invalid()
  let probe: { streams?: Array<Record<string, any>>; packets?: Array<Record<string, any>> }
  try { probe = JSON.parse(result.data.toString('utf8')) } catch { return invalid() }
  if (!Array.isArray(probe.streams) || !Array.isArray(probe.packets) || probe.streams.length > 16 || probe.packets.length > 256) invalid()
  const matched = probe.streams.filter(stream => stream.codec_type === 'video' && stream.codec_name === 'av1' &&
    Number(stream.id) === track.id && Number(stream.nb_frames) === track.count)
  if (matched.length !== 1) invalid()
  const stream = matched[0]
  if (!Number.isInteger(stream.index) || stream.index < 0 || stream.index >= 16) invalid()
  dimensions(stream.width, stream.height)
  if (stream.width !== track.width || stream.height !== track.height) invalid()
  if (stream.color_primaries && !['unknown', 'unspecified', 'bt709'].includes(stream.color_primaries)) invalid()
  if (stream.color_transfer && !['unknown', 'unspecified', 'iec61966-2-1'].includes(stream.color_transfer)) invalid()
  const packetFrames = (item: Record<string, any>): DisplayTime[] => {
    const match = typeof item.time_base === 'string' && /^(\d+)\/(\d+)$/.exec(item.time_base)
    if (!match) invalid()
    const scale = Number(match[1]) / Number(match[2])
    if (!Number.isFinite(scale) || scale <= 0) invalid()
    const packets = probe.packets!.filter(packet => packet.stream_index === item.index)
    if (!packets.length || packets.length > track.count) invalid()
    return packets.map(packet => {
      if (!Number.isSafeInteger(packet.pts) || !Number.isSafeInteger(packet.duration) || packet.duration <= 0) invalid()
      return { start: packet.pts * scale, duration: packet.duration * scale }
    }).sort((a, b) => a.start - b.start)
  }
  let frames = packetFrames(stream)
  let alphaStream: number | undefined
  if (track.alphaId !== undefined) {
    const alpha = probe.streams.filter(item => item.codec_type === 'video' && item.codec_name === 'av1' &&
      Number(item.id) === track.alphaId && Number(item.nb_frames) === track.count)
    if (alpha.length !== 1 || !Number.isInteger(alpha[0].index) || alpha[0].index < 0 || alpha[0].index >= 16 ||
        alpha[0].width !== stream.width || alpha[0].height !== stream.height ||
        typeof alpha[0].pix_fmt !== 'string' || !/^gray(?:10le|12le)?$/.test(alpha[0].pix_fmt)) invalid()
    const alphaFrames = packetFrames(alpha[0])
    // Metadata probing is packet-limited and can stop between the two tracks.
    frames = frames.slice(0, Math.min(frames.length, alphaFrames.length))
    for (let i = 0; i < frames.length; i++) {
      const tolerance = Number.EPSILON * Math.max(1, Math.abs(frames[i].start), frames[i].duration) * 8
      if (Math.abs(frames[i].start - alphaFrames[i].start) > tolerance ||
          Math.abs(frames[i].duration - alphaFrames[i].duration) > tolerance) invalid()
    }
    const rotation = (item: Record<string, any>) => JSON.stringify(item.side_data_list ?? [])
    if (rotation(alpha[0]) !== rotation(stream)) invalid()
    alphaStream = alpha[0].index
  }
  const origin = frames[0].start
  for (let i = 0; i < frames.length; i++) {
    frames[i].start -= origin
    if (!Number.isFinite(frames[i].start) || !Number.isFinite(frames[i].duration) ||
        frames[i].duration <= 0 || (i > 0 && frames[i].start <= frames[i - 1].start)) invalid()
  }
  const knownDuration = Number(stream.duration)
  const visibleEnd = frames.at(-1)!.start + frames.at(-1)!.duration
  const duration = Number.isFinite(knownDuration) && knownDuration > 0 ? Math.max(knownDuration, visibleEnd) : visibleEnd
  const rotations: number[] = []
  if (Array.isArray(stream.side_data_list)) {
    for (const side of stream.side_data_list) {
      if (side.rotation === undefined) continue
      if (typeof side.rotation !== 'number') invalid()
      rotations.push(side.rotation)
    }
  }
  if (rotations.length > 1 || rotations.some(n => !Number.isFinite(n) || Math.abs(n / 90 - Math.round(n / 90)) > 0.001)) invalid()
  // FFmpeg applies the display matrix itself. We only need the resulting size.
  const rotated = rotations.length && Math.abs(Math.round(rotations[0] / 90)) % 2 === 1
  return { width: rotated ? stream.height : stream.width, height: rotated ? stream.width : stream.height,
    orientation: 1, frames, duration, stream: stream.index, alphaStream }
}

function orientationFilters(value: number): string[] {
  switch (value) {
    case 2: return ['hflip']
    case 3: return ['hflip', 'vflip']
    case 4: return ['vflip']
    case 5: return ['transpose=clock', 'hflip']
    case 6: return ['transpose=clock']
    case 7: return ['transpose=clock', 'vflip']
    case 8: return ['transpose=cclock']
    default: return []
  }
}

function targets(plan: Plan): number[] {
  const pixels = decoderPixels(plan.width, plan.height)
  const planes = plan.alphaStream === undefined ? 1 : 2
  // Leave decoder pipeline headroom. A very large canvas can still yield its
  // opening frame only when there is enough room for the decoder pipeline.
  const pixelFrames = Math.floor(maxDecodedPixels / (pixels * planes))
  if (pixelFrames <= 4) return []
  const limit = Math.min(plan.frames.length, Math.floor(maxAnimationFrames / planes) - 4, pixelFrames - 4)
  return planTimeline(plan.frames, plan.duration, limit)
}

// FFmpeg's PNG decoder preserves channel values but does not apply ICC/gamma
// profiles. Reattach bounded original colour chunks to each small decoded PNG
// and ask libvips to convert that frame to sRGB. No original frame stack is built.
async function pngToSrgb(rgba: Buffer, width: number, height: number, colours: Buffer[], signal: AbortSignal): Promise<Buffer> {
  if (!colours.length) return rgba
  checkAbort(signal)
  const png = await sharp(rgba, { raw: { width, height, channels: 4 } }).png().timeout({ seconds: 5 }).toBuffer()
  checkAbort(signal)
  const withColour = Buffer.concat([png.subarray(0, 33), ...colours, png.subarray(33)])
  const converted = await sharp(withColour, { limitInputPixels: MAX_INPUT_PIXELS }).toColourspace('srgb').ensureAlpha().raw().timeout({ seconds: 5 }).toBuffer()
  checkAbort(signal)
  if (converted.length !== rgba.length) invalid()
  return converted
}

/** Return composited, timed candidates, or [] for a still/unavailable decoder. */
export async function sequenceFrames(input: Buffer, mime: string, signal: AbortSignal): Promise<Frame[]> {
  const stopAt = performance.now() + 30_000
  checkAbort(signal)
  if (mime !== 'image/png' && mime !== 'image/avif') return []
  if (input.length > maxImageBytes) invalid()
  let plan: Plan | null
  if (mime === 'image/png') plan = pngPlan(input)
  else {
    const track = avifTrack(input)
    plan = track ? await avifPlan(input, track, signal) : null
  }
  if (!plan || plan.frames.length < 2) return []
  checkAbort(signal)
  const selected = targets(plan)
  if (!selected.length) return []
  const swapped = plan.orientation >= 5
  const sourceWidth = swapped ? plan.height : plan.width
  const sourceHeight = swapped ? plan.width : plan.height
  const scale = Math.min(1, previewEdge / Math.max(sourceWidth, sourceHeight))
  const width = Math.max(1, Math.round(sourceWidth * scale))
  const height = Math.max(1, Math.round(sourceHeight * scale))
  const frameBytes = width * height * 4
  const selection = `select=${selected.map(index => `eq(n\\,${index})`).join('+')}`
  const transform = [
    ...orientationFilters(plan.orientation), `scale=${width}:${height}:flags=bicubic`, 'format=rgba',
  ].join(',')
  const filterArgs = plan.alphaStream === undefined
    ? ['-map', `0:${plan.stream}`, '-vf', `${selection},${transform}`]
    : ['-filter_complex_threads', '1', '-filter_complex',
      `[0:${plan.stream}]${selection},format=rgba[c];[0:${plan.alphaStream}]${selection},format=gray[a];[c][a]alphamerge,${transform}[v]`,
      '-map', '[v]']
  const inputArgs = mime === 'image/png'
    ? ['-v', 'error', '-max_alloc', String(MAX_ALLOC), '-protocol_whitelist', 'pipe', '-format_whitelist', 'apng',
      '-codec_whitelist', 'apng', '-threads', '1', '-max_pixels', String(decoderPixels(plan.width, plan.height)), '-ignore_loop', '1', '-default_fps', '10',
      '-noautorotate', '-f', 'apng']
    : commonInput(decoderPixels(plan.width, plan.height))
  const result = await run('ffmpeg', [
    ...inputArgs, '-nostdin', '-i', 'pipe:0', '-filter_threads', '1', ...filterArgs, '-an', '-sn', '-dn',
    '-fps_mode', 'passthrough', '-frames:v', String(selected.length),
    '-c:v', 'rawvideo', '-threads', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1',
  ], input, signal, frameBytes * selected.length, 20_000)
  if (result.unavailable) return []
  if (result.overflow || result.data.length % frameBytes) invalid()
  const complete = result.data.length / frameBytes
  if (!complete) {
    if (result.timedOut) return []
    invalid()
  }
  const frames: Frame[] = []
  for (let i = 0; i < complete; i++) {
    // The two bounded Sharp colour operations can each take five seconds;
    // don't start one unless cleanup and fallback still have time remaining.
    if (plan.pngColours?.length && performance.now() + 10_000 > stopAt) break
    const raw = Buffer.from(result.data.subarray(i * frameBytes, (i + 1) * frameBytes))
    const rgba = plan.pngColours ? await pngToSrgb(raw, width, height, plan.pngColours, signal) : raw
    frames.push({ rgba, width, height, time: Math.max(0, Math.min(1, plan.frames[selected[i]].start / plan.duration)) })
  }
  return frames
}
