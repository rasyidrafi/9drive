import { MAX_INPUT_PIXELS } from './still.js'
import type { DisplayTime } from './timeline.js'

const MAX_AVIF_BOXES_PER_LEVEL = 10_000
const MAX_AVIF_TRACK_SAMPLES = 1_000_000
const BOX_HEADER_BYTES = 8
const LARGE_BOX_HEADER_BYTES = 16
const FULL_BOX_HEADER_BYTES = 4
const FTYP_FIXED_BYTES = 16
const BRAND_BYTES = 4
const VISUAL_SAMPLE_ENTRY_BYTES = 78
const ALPHA_AUX_TYPE = 'urn:mpeg:mpegB:cicp:systems:auxiliary:alpha'
export const MAX_PROBE_STREAMS = 16
export const MAX_PROBE_PACKETS = 256
const TIMESTAMP_EPSILON_FACTOR = 8

export type AvifTrack = { id: number; count: number; width: number; height: number; alphaId?: number }
type TrackEntry = Omit<AvifTrack, 'alphaId'> & { handler: string; references: Box[]; auxType: string }
type Box = { type: string; payload: Buffer }

function invalidAvif(): never { throw new Error('invalid or unsupported image sequence') }

function readBoxHeader(input: Buffer, start: number): { size: number; header: number } {
  const remaining = input.length - start
  if (remaining < BOX_HEADER_BYTES) invalidAvif()
  const size = input.readUInt32BE(start)
  if (size === 0) return { size: remaining, header: BOX_HEADER_BYTES }
  if (size !== 1) return { size, header: BOX_HEADER_BYTES }
  if (remaining < LARGE_BOX_HEADER_BYTES) invalidAvif()
  const large = input.readBigUInt64BE(start + BOX_HEADER_BYTES)
  if (large > BigInt(Number.MAX_SAFE_INTEGER)) invalidAvif()
  return { size: Number(large), header: LARGE_BOX_HEADER_BYTES }
}

function readBoxes(input: Buffer): Box[] {
  const result: Box[] = []
  let start = 0
  while (start < input.length) {
    if (result.length >= MAX_AVIF_BOXES_PER_LEVEL) invalidAvif()
    const { size, header } = readBoxHeader(input, start)
    if (size < header || size > input.length - start) invalidAvif()
    const end = start + size
    const type = input.toString('ascii', start + BRAND_BYTES, start + BOX_HEADER_BYTES)
    result.push({ type, payload: input.subarray(start + header, end) })
    start = end
  }
  return result
}

function onlyBox(list: Box[], type: string): Buffer {
  const matching = list.filter(box => box.type === type)
  if (matching.length !== 1) invalidAvif()
  return matching[0].payload
}

function checkAvifColour(boxes: Box[]): void {
  // WHY: FFmpeg does not apply ICC or convert AV1 gamut/transfer to sRGB; reject known incompatible colour.
  for (const { payload } of boxes.filter(box => box.type === 'colr')) {
    const cicpBytes = 11
    const transferOffset = 6
    if (payload.length < BRAND_BYTES) invalidAvif()
    const type = payload.toString('ascii', 0, BRAND_BYTES)
    if (type === 'prof' || type === 'rICC') invalidAvif()
    if (type !== 'nclx') continue
    if (payload.length < cicpBytes) invalidAvif()
    const primaries = payload.readUInt16BE(BRAND_BYTES)
    const transfer = payload.readUInt16BE(transferOffset)
    const srgbTransfer = 13
    if (![1, 2].includes(primaries) || ![2, srgbTransfer].includes(transfer)) invalidAvif()
  }
}

function hasTimedAvifBrand(input: Buffer): boolean {
  if (input.length < FTYP_FIXED_BYTES || input.toString('ascii', BRAND_BYTES, BOX_HEADER_BYTES) !== 'ftyp') invalidAvif()
  const size = input.readUInt32BE(0)
  if (size < FTYP_FIXED_BYTES || size > input.length) invalidAvif()
  if (size % BRAND_BYTES !== 0) invalidAvif()
  const major = input.toString('ascii', BOX_HEADER_BYTES, BOX_HEADER_BYTES + BRAND_BYTES)
  if (major !== 'avif' && major !== 'avis') invalidAvif()
  if (major === 'avis') return true
  return hasCompatibleSequenceBrand(input.subarray(FTYP_FIXED_BYTES, size))
}

function hasCompatibleSequenceBrand(brands: Buffer): boolean {
  for (let at = 0; at < brands.length; at += BRAND_BYTES) {
    if (brands.toString('ascii', at, at + BRAND_BYTES) === 'avis') return true
  }
  return false
}

function checkItemColours(root: Box[]): void {
  for (const { payload } of root.filter(box => box.type === 'meta')) {
    if (payload.length < FULL_BOX_HEADER_BYTES) invalidAvif()
    const meta = readBoxes(payload.subarray(FULL_BOX_HEADER_BYTES))
    for (const iprp of meta.filter(box => box.type === 'iprp')) {
      const properties = readBoxes(iprp.payload).filter(box => box.type === 'ipco')
      for (const ipco of properties) checkAvifColour(readBoxes(ipco.payload))
    }
  }
}

function readTrackId(header: Buffer): number {
  const minimumHeaderBytes = 24
  const idOffsets = { version0: 12, version1: 20 }
  if (header.length < minimumHeaderBytes || header[0] > 1) invalidAvif()
  const id = header.readUInt32BE(header[0] === 1 ? idOffsets.version1 : idOffsets.version0)
  if (id === 0) invalidAvif()
  return id
}

function readSampleEntry(table: Box[]): Buffer {
  const description = onlyBox(table, 'stsd')
  if (description.length < LARGE_BOX_HEADER_BYTES || description.readUInt32BE(FULL_BOX_HEADER_BYTES) !== 1) invalidAvif()
  const entries = readBoxes(description.subarray(BOX_HEADER_BYTES))
  if (entries.length !== 1) invalidAvif()
  const entry = onlyBox(entries, 'av01')
  if (entry.length < VISUAL_SAMPLE_ENTRY_BYTES) invalidAvif()
  return entry
}

function checkSquarePixels(properties: Box[]): void {
  const aspect = properties.filter(part => part.type === 'pasp')
  if (aspect.length > 1) invalidAvif()
  const ratio = aspect.at(0)?.payload
  if (ratio) {
    if (ratio.length !== BOX_HEADER_BYTES) invalidAvif()
    const horizontal = ratio.readUInt32BE(0)
    if (horizontal === 0 || horizontal !== ratio.readUInt32BE(BRAND_BYTES)) invalidAvif()
  }
}

function readAuxType(properties: Box[]): string {
  const aux = properties.filter(part => part.type === 'auxi')
  if (aux.length > 1) invalidAvif()
  const value = aux.at(0)?.payload
  return value && value.length > FULL_BOX_HEADER_BYTES ? value.toString('ascii', FULL_BOX_HEADER_BYTES).replace(/\0$/, '') : ''
}

function readSampleCount(table: Box[]): number {
  const countOffset = 8
  const minimumSizeBytes = 12
  const sizes = table.filter(part => part.type === 'stsz' || part.type === 'stz2')
  if (sizes.length !== 1 || sizes[0].payload.length < minimumSizeBytes) invalidAvif()
  const count = sizes[0].payload.readUInt32BE(countOffset)
  if (count === 0 || count > MAX_AVIF_TRACK_SAMPLES) invalidAvif()
  return count
}

function readAvifTrack(payload: Buffer): TrackEntry {
  const track = readBoxes(payload)
  const id = readTrackId(onlyBox(track, 'tkhd'))
  const refs = track.filter(part => part.type === 'tref')
  if (refs.length > 1) invalidAvif()
  const media = readBoxes(onlyBox(track, 'mdia'))
  const handlerBox = onlyBox(media, 'hdlr')
  const handlerOffset = 8
  const handlerEnd = handlerOffset + BRAND_BYTES
  if (handlerBox.length < handlerEnd) invalidAvif()
  const handler = handlerBox.toString('ascii', handlerOffset, handlerEnd)
  const table = readBoxes(onlyBox(readBoxes(onlyBox(media, 'minf')), 'stbl'))
  const entry = readSampleEntry(table)
  const offsets = { width: 24, height: 26 }
  const width = entry.readUInt16BE(offsets.width)
  const height = entry.readUInt16BE(offsets.height)
  if (width === 0 || height === 0 || width * height > MAX_INPUT_PIXELS) invalidAvif()
  const properties = readBoxes(entry.subarray(VISUAL_SAMPLE_ENTRY_BYTES))
  checkAvifColour(properties)
  checkSquarePixels(properties)
  return { id, count: readSampleCount(table), width, height, handler,
    references: refs.length === 1 ? readBoxes(refs[0].payload) : [], auxType: readAuxType(properties) }
}

function readAlphaTrackId(alpha: TrackEntry, primary: TrackEntry): number {
  // WHY: Depth and other auxiliary tracks are not colour; merge only explicitly paired, synchronized alpha.
  if (alpha.id === primary.id || alpha.handler !== 'auxv' || alpha.count !== primary.count) invalidAvif()
  if (!isAlphaPlane(alpha, primary)) invalidAvif()
  const ref = alpha.references[0]
  if (alpha.references.length !== 1 || ref.type !== 'auxl' || ref.payload.length !== BRAND_BYTES) invalidAvif()
  if (ref.payload.readUInt32BE(0) !== primary.id) invalidAvif()
  return alpha.id
}

function isAlphaPlane(alpha: TrackEntry, primary: TrackEntry): boolean {
  return alpha.width === primary.width && alpha.height === primary.height && alpha.auxType === ALPHA_AUX_TYPE
}

export function parseAvifTrack(input: Buffer): AvifTrack | null {
  if (!hasTimedAvifBrand(input)) return null
  const root = readBoxes(input)
  checkItemColours(root)
  const tracks = readBoxes(onlyBox(root, 'moov')).filter(box => box.type === 'trak')
  if (tracks.length < 1 || tracks.length > 2) invalidAvif()
  const parsed = tracks.map(box => readAvifTrack(box.payload))
  const primaryTracks = parsed.filter(track => track.handler === 'pict')
  if (primaryTracks.length !== 1) invalidAvif()
  const [primary] = primaryTracks
  if (primary.references.length > 0 || primary.auxType !== '') invalidAvif()
  const auxiliary = parsed.find(track => track !== primary)
  const alphaId = auxiliary ? readAlphaTrackId(auxiliary, primary) : undefined
  const { id, count, width, height } = primary
  return count === 1 ? null : { id, count, width, height, alphaId }
}

type ProbeRecord = Record<string, unknown>
type ProbeStream = ProbeRecord & { index: number }
export type AvifProbe = { stream: number; alphaStream?: number; frames: DisplayTime[]; duration: number; sideData: unknown }

function probeRecord(value: unknown): ProbeRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalidAvif()
  return value as ProbeRecord
}

function probeList(value: unknown, limit: number): ProbeRecord[] {
  if (!Array.isArray(value) || value.length > limit) invalidAvif()
  return value.map(probeRecord)
}

function probeStream(streams: ProbeRecord[], { id, count, width, height }: AvifTrack): ProbeStream {
  const found = streams.filter(item => item.codec_type === 'video' && item.codec_name === 'av1' && Number(item.id) === id && Number(item.nb_frames) === count)
  if (found.length !== 1) invalidAvif()
  const stream = found[0]
  const { index } = stream
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= MAX_PROBE_STREAMS) invalidAvif()
  if (stream.width !== width || stream.height !== height) invalidAvif()
  return { ...stream, index }
}

function packetTimes(stream: ProbeStream, { packets, count }: { packets: ProbeRecord[]; count: number }): DisplayTime[] {
  const match = typeof stream.time_base === 'string' ? /^(\d+)\/(\d+)$/.exec(stream.time_base) : null
  if (!match) invalidAvif()
  const scale = Number(match[1]) / Number(match[2])
  if (!Number.isFinite(scale) || scale <= 0) invalidAvif()
  const selected = packets.filter(packet => packet.stream_index === stream.index)
  if (selected.length === 0 || selected.length > count) invalidAvif()
  return selected.map(({ pts, duration }) => {
    if (typeof pts !== 'number' || !Number.isSafeInteger(pts)) invalidAvif()
    if (typeof duration !== 'number' || !Number.isSafeInteger(duration) || duration <= 0) invalidAvif()
    return { start: pts * scale, duration: duration * scale }
  }).sort((first, second) => first.start - second.start)
}

function synchronizedFrames(frames: DisplayTime[], alpha: DisplayTime[]): DisplayTime[] {
  // WHY: The packet limit can stop probing between the paired tracks.
  return frames.slice(0, Math.min(frames.length, alpha.length)).map((frame, index) => {
    const tolerance = Number.EPSILON * Math.max(1, Math.abs(frame.start), frame.duration) * TIMESTAMP_EPSILON_FACTOR
    const paired = alpha.at(index) ?? invalidAvif()
    if (Math.abs(frame.start - paired.start) > tolerance || Math.abs(frame.duration - paired.duration) > tolerance) invalidAvif()
    return frame
  })
}

function supportedColour(value: unknown, supported: string): boolean {
  return !Boolean(value) || value === 'unknown' || value === 'unspecified' || value === supported
}

function checkAlphaStream(alpha: ProbeStream, stream: ProbeStream): void {
  if (typeof alpha.pix_fmt !== 'string' || !/^gray(?:10le|12le)?$/.test(alpha.pix_fmt)) invalidAvif()
  if (JSON.stringify(alpha.side_data_list ?? []) !== JSON.stringify(stream.side_data_list ?? [])) invalidAvif()
}

export function parseAvifProbe(data: Buffer, track: AvifTrack): AvifProbe {
  let json: unknown
  try { json = JSON.parse(data.toString('utf8')) } catch { invalidAvif() }
  const raw = probeRecord(json)
  const streams = probeList(raw.streams, MAX_PROBE_STREAMS)
  const options = { packets: probeList(raw.packets, MAX_PROBE_PACKETS), count: track.count }
  const stream = probeStream(streams, track)
  if (!supportedColour(stream.color_primaries, 'bt709') || !supportedColour(stream.color_transfer, 'iec61966-2-1')) invalidAvif()
  let frames = packetTimes(stream, options)
  let alphaStream: number | undefined
  if (track.alphaId !== undefined) {
    const alpha = probeStream(streams, { ...track, id: track.alphaId })
    checkAlphaStream(alpha, stream)
    frames = synchronizedFrames(frames, packetTimes(alpha, options))
    alphaStream = alpha.index
  }
  return { frames, duration: Number(stream.duration), stream: stream.index, alphaStream, sideData: stream.side_data_list }
}
