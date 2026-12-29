import { presentationJitter } from './presentation-timing.js'
import { unsafe } from '../compression/validate-io.js'
import { checkDataReference, movieReader } from '../compression/validate-mp4.js'

type Reader = ReturnType<typeof movieReader>
type Box = ReturnType<Reader['parse']>[number]
type Extent = { start: bigint; end: bigint }
const word = 4
const wideWord = 8
const fullHeader = 2 * word
const versionOne = 0x01000000
const unitRate = 0x10000
const maxChunks = 200_000
const maxSamples = 4_000_000
const referenceOffset = 6
const rollDescriptionBytes = 18
const rollMappingBytes = 20
const mediaHeaderBytes = { narrow: 24, wide: 36 }
const editBytes = { narrow: 20, wide: 28 }
const clockOffset = { narrow: 12, wide: 20 }
const trackDurationOffset = { narrow: 20, wide: 28 }
const runBytes = fullHeader + word
const aacFrame = 1024n
const zero = 0n

function one(list: Box[], type: string) {
  const matches = list.filter(box => box.type === type)
  if (matches.length !== 1) unsafe()
  return matches[0]
}

function fields({ children }: Reader, { box, allowed }: { box: Box; allowed: string[] }) {
  const items = children(box)
  if (items.some(item => !allowed.includes(item.type)) || new Set(items.map(item => item.type)).size !== items.length) unsafe()
  return items
}

function payload(data: Buffer, box: Box) { return data.subarray(box.data, box.end) }
function table(bytes: Buffer, { width, signed = false }: { width: number; signed?: boolean }) {
  const flags = bytes.readUInt32BE()
  if (flags !== 0 && !(signed && flags === versionOne)) unsafe()
  const count = bytes.readUInt32BE(word)
  if (count * width !== bytes.length - fullHeader) unsafe()
  return count
}

function versionField(version: number, layout: { narrow: number; wide: number }) {
  if (version === 0) return layout.narrow
  if (version === 1) return layout.wide
  return unsafe()
}

function clock(bytes: Buffer) {
  const offset = versionField(bytes[0], clockOffset)
  if (!offset || ![0, versionOne].includes(bytes.readUInt32BE())) unsafe()
  const scale = BigInt(bytes.readUInt32BE(offset))
  const duration = bytes[0] === 0 ? BigInt(bytes.readUInt32BE(offset + word)) : bytes.readBigUInt64BE(offset + word)
  if (!scale || !duration) unsafe()
  return { scale, duration }
}

type Clock = ReturnType<typeof clock>
function checkEdit(reader: Reader, { box, media, duration }: { box: Box; media: Clock; duration: bigint }) {
  const list = fields(reader, { box, allowed: ['elst'] })
  const bytes = payload(reader.data, one(list, 'elst'))
  const version = bytes[0]
  if (bytes.length !== versionField(version, editBytes) || ![0, versionOne].includes(bytes.readUInt32BE()) ||
    bytes.readUInt32BE(word) !== 1 || bytes.readUInt32BE(bytes.length - word) !== unitRate) unsafe()
  const segment = version === 0 ? BigInt(bytes.readUInt32BE(fullHeader)) : bytes.readBigUInt64BE(fullHeader)
  const start = version === 0 ? BigInt(bytes.readInt32BE(fullHeader + word)) : bytes.readBigInt64BE(fullHeader + wideWord)
  if (segment !== duration || start < zero || start >= media.duration) unsafe()
  return start
}

function trackLength(tkhd: Buffer, movie: Clock) {
  const offset = versionField(tkhd[0], trackDurationOffset)
  const duration = tkhd[0] === 0 ? BigInt(tkhd.readUInt32BE(offset)) : tkhd.readBigUInt64BE(offset)
  if (!duration || duration > movie.duration) unsafe()
  return duration
}

function editStart(reader: Reader, { edit, media, duration }: { edit: Box | undefined; media: Clock; duration: bigint }) {
  if (!edit) return zero
  try { return checkEdit(reader, { box: edit, media, duration }) }
  catch (error) {
    if (error instanceof Error && error.message === 'Unsafe or unsupported compression output') throw new Error('AMBIGUOUS_PRESENTATION')
    throw error
  }
}

function rejectIncompleteTimeline(edit: Box | undefined): never {
  if (edit) throw new Error('AMBIGUOUS_PRESENTATION')
  return unsafe()
}

function timeline(reader: Reader, { track, header, movie, audio }: { track: Box[]; header: Box; movie: Clock; audio: boolean }) {
  const bytes = payload(reader.data, header)
  if (bytes.length !== versionField(bytes[0], mediaHeaderBytes)) unsafe()
  const media = clock(bytes)
  const duration = trackLength(payload(reader.data, one(track, 'tkhd')), movie)
  const edit = track.find(item => item.type === 'edts')
  const start = editStart(reader, { edit, media, duration })
  // WHY: A B-frame composition offset need not shorten the presentation; AAC priming can.
  const presented = duration * media.scale
  const padding = audio && edit ? aacFrame : zero
  const target = (audio ? media.duration - start : media.duration) * movie.scale
  // WHY: A coarse movie tick can span many frames. Never permit an edit to
  // WHY: shorten video, and bound audio trimming independently of that clock.
  if (presented + padding * movie.scale < target || presented > target + media.scale) rejectIncompleteTimeline(edit)
  return { ticks: media.duration, scale: media.scale, duration, audio, start }
}

function checkTiming(bytes: Buffer, { samples, duration }: { samples: number; duration?: bigint }) {
  const entries = table(bytes, { width: fullHeader, signed: duration === undefined })
  let total = 0
  let ticks = zero
  for (let index = 1; index <= entries; index++) {
    const count = bytes.readUInt32BE(index * fullHeader)
    if (!count) unsafe()
    total += count
    if (duration !== undefined) {
      const delta = bytes.readUInt32BE(index * fullHeader + word)
      if (!delta) unsafe()
      ticks += BigInt(count) * BigInt(delta)
    }
  }
  if (total !== samples || (duration !== undefined && ticks !== duration)) unsafe()
}

type Timeline = ReturnType<typeof timeline>

type PresentationInterval = { start: bigint; duration: bigint }
type OffsetCursor = { bytes: Buffer; position: number; remaining: number; value: bigint }
const maxPresentationFrames = 216_000

function nextOffset(cursor: OffsetCursor): bigint {
  if (cursor.remaining === 0) {
    cursor.remaining = cursor.bytes.readUInt32BE(cursor.position)
    cursor.value = BigInt(cursor.bytes[0] === 0
      ? cursor.bytes.readUInt32BE(cursor.position + word)
      : cursor.bytes.readInt32BE(cursor.position + word))
    cursor.position += fullHeader
  }
  cursor.remaining--
  return cursor.value
}

function presentationIntervals(stts: Buffer, offsets?: Buffer): PresentationInterval[] {
  const intervals: PresentationInterval[] = []
  const cursor = offsets === undefined ? undefined : { bytes: offsets, position: fullHeader, remaining: 0, value: zero }
  let dts = zero
  for (let pos = fullHeader; pos < stts.length; pos += fullHeader) {
    const count = stts.readUInt32BE(pos)
    const duration = BigInt(stts.readUInt32BE(pos + word))
    for (let index = 0; index < count; index++) {
      intervals.push({ start: dts + (cursor === undefined ? zero : nextOffset(cursor)), duration })
      dts += duration
    }
  }
  return intervals
}

// WHY: Reordered samples must partition the intended interval, not hide edits.
function provePresentation(intervals: PresentationInterval[], timing: Timeline) {
  intervals.sort((left, right) => left.start < right.start ? -1 : left.start > right.start ? 1 : 0)
  if (intervals[0]?.start !== timing.start) unsafe()
  const jitter = presentationJitter(intervals, timing)
  if (jitter === undefined) unsafe()
  return jitter
}

function checkPresentation(reader: Reader, { boxes, timing, samples }: { boxes: Box[]; timing: Timeline; samples: number }) {
  const stts = payload(reader.data, one(boxes, 'stts'))
  checkTiming(stts, { samples, duration: timing.ticks })
  const composition = boxes.find(box => box.type === 'ctts')
  if (timing.audio) {
    if (composition || timing.start > aacFrame) unsafe()
    return undefined
  }
  if (samples > maxPresentationFrames) unsafe()
  const offsets = composition === undefined ? undefined : payload(reader.data, composition)
  if (offsets !== undefined) checkTiming(offsets, { samples })
  const intervals = presentationIntervals(stts, offsets)
  const jitter = provePresentation(intervals, timing)
  return { scale: timing.scale, intervals, jitter }
}

function checkSync(bytes: Buffer, samples: number) {
  const count = table(bytes, { width: word })
  let previous = 0
  for (let index = 0; index < count; index++) {
    const sample = bytes.readUInt32BE(fullHeader + index * word)
    if (sample <= previous || sample > samples) unsafe()
    previous = sample
  }
}

function checkRoll(data: Buffer, { boxes, samples }: { boxes: Box[]; samples: number }) {
  const desc = payload(data, one(boxes, 'sgpd'))
  const group = payload(data, one(boxes, 'sbgp'))
  if (desc.length !== rollDescriptionBytes || desc.readUInt32BE() !== versionOne || desc.toString('latin1', word, fullHeader) !== 'roll' ||
    desc.readUInt32BE(fullHeader) !== 2 || desc.readUInt32BE(runBytes) !== 1) unsafe()
  checkMapping(group, samples)
}

function checkMapping(group: Buffer, samples: number) {
  if (group.length !== rollMappingBytes || group.readUInt32BE() !== 0 || group.toString('latin1', word, fullHeader) !== 'roll' ||
    group.readUInt32BE(fullHeader) !== 1 || group.readUInt32BE(runBytes) !== samples || group.readUInt32BE(runBytes + word) !== 1) unsafe()
}

function sampleSizes(bytes: Buffer) {
  const fixed = bytes.readUInt32BE(word)
  const count = bytes.readUInt32BE(fullHeader)
  if (bytes.readUInt32BE() !== 0 || !count || count > maxSamples || bytes.length !== runBytes + (fixed ? 0 : count * word)) unsafe()
  function size(first: number, length: number) {
    if (!length || first + length > count) unsafe()
    if (fixed) return BigInt(fixed) * BigInt(length)
    let total = zero
    for (let index = first; index < first + length; index++) {
      const value = bytes.readUInt32BE(runBytes + index * word)
      if (!value) unsafe()
      total += BigInt(value)
    }
    return total
  }
  return { count, size }
}

function chunkRuns(bytes: Buffer, chunks: number) {
  const runs = table(bytes, { width: runBytes })
  if (!runs || runs > chunks || bytes.readUInt32BE(fullHeader) !== 1) unsafe()
  let run = 0
  let next = 1
  let length = 0
  return (chunk: number) => {
    if (chunk === next) {
      const pos = fullHeader + run * runBytes
      length = bytes.readUInt32BE(pos + word)
      if (bytes.readUInt32BE(pos + fullHeader) !== 1) unsafe()
      run++
      next = run < runs ? bytes.readUInt32BE(pos + runBytes) : chunks + 1
      if (next <= chunk || (run < runs && next > chunks)) unsafe()
    }
    return length
  }
}

function collectChunks(data: Buffer, { boxes, sizes, extents }: { boxes: Box[]; sizes: ReturnType<typeof sampleSizes>; extents: Extent[] }) {
  const offsets = boxes.filter(box => ['stco', 'co64'].includes(box.type))
  if (offsets.length !== 1) unsafe()
  const bytes = payload(data, offsets[0])
  const width = offsets[0].type === 'stco' ? word : wideWord
  const chunks = table(bytes, { width })
  if (!chunks || chunks > sizes.count || extents.length + chunks > maxChunks) unsafe()
  const run = chunkRuns(payload(data, one(boxes, 'stsc')), chunks)
  let sample = 0
  for (let index = 0; index < chunks; index++) {
    const count = run(index + 1)
    const pos = fullHeader + index * width
    const start = width === word ? BigInt(bytes.readUInt32BE(pos)) : bytes.readBigUInt64BE(pos)
    extents.push({ start, end: start + sizes.size(sample, count) })
    sample += count
  }
  if (sample !== sizes.count) unsafe()
}

function validateSamples(reader: Reader, { boxes, timing, extents }: { boxes: Box[]; timing: Timeline; extents: Extent[] }) {
  const { data, children } = reader
  const desc = one(boxes, 'stsd')
  const entries = children(desc, fullHeader)
  if (data.readUInt32BE(desc.data) !== 0 || data.readUInt32BE(desc.data + word) !== 1 || entries.length !== 1 ||
    payload(data, entries[0]).readUInt16BE(referenceOffset) !== 1) unsafe()
  const sizes = sampleSizes(payload(data, one(boxes, 'stsz')))
  const presentation = checkPresentation(reader, { boxes, timing, samples: sizes.count })
  for (const box of boxes) {
    if (box.type === 'stss') checkSync(payload(data, box), sizes.count)
  }
  if (boxes.some(box => ['sgpd', 'sbgp'].includes(box.type))) checkRoll(data, { boxes, samples: sizes.count })
  collectChunks(data, { boxes, sizes, extents })
  return presentation
}

function readTrack(reader: Reader, { box, movie, extents }: { box: Box; movie: Clock; extents: Extent[] }) {
  const track = fields(reader, { box, allowed: ['tkhd', 'mdia', 'edts'] })
  const media = fields(reader, { box: one(track, 'mdia'), allowed: ['mdhd', 'hdlr', 'minf'] })
  const handler = payload(reader.data, one(media, 'hdlr')).toString('latin1', fullHeader, runBytes)
  if (!['vide', 'soun'].includes(handler)) unsafe()
  const timing = timeline(reader, { track, header: one(media, 'mdhd'), movie, audio: handler === 'soun' })
  const header = handler === 'vide' ? 'vmhd' : 'smhd'
  const info = fields(reader, { box: one(media, 'minf'), allowed: [header, 'dinf', 'stbl'] })
  one(info, header)
  checkDataReference(reader, one(info, 'dinf'))
  const allowed = ['stsd', 'stts', 'ctts', 'stsc', 'stsz', 'stco', 'co64', 'stss']
  if (handler === 'soun') allowed.push('sgpd', 'sbgp')
  const presentation = validateSamples(reader, { boxes: fields(reader, { box: one(info, 'stbl'), allowed }), timing, extents })
  return { handler, duration: timing.duration, presentation }
}

// WHY: Require a complete partition of the single mdat, not just in-range chunk starts.
function checkStreams(reader: Reader, { roots, extents }: { roots: Box[]; extents: Extent[] }) {
  const movie = clock(payload(reader.data, one(roots, 'mvhd')))
  const tracks = roots.filter(box => box.type === 'trak')
  if (tracks.length === 0 || tracks.length > 2) unsafe()
  const streams = tracks.map(track => readTrack(reader, { box: track, movie, extents }))
  const handlers = new Set(streams.map(stream => stream.handler))
  if (!handlers.has('vide') || handlers.size !== tracks.length || !streams.some(stream => stream.duration === movie.duration)) unsafe()
  const presentation = streams.find(stream => stream.handler === 'vide')?.presentation
  if (!presentation) unsafe()
  const audio = streams.find(stream => stream.handler === 'soun')
  return { ...presentation, audio: audio ? { duration: audio.duration, scale: movie.scale } : undefined }
}

export function assertCompleteRecoveryMovie(data: Buffer, { start, end, repaired = false }: Extent & { repaired?: boolean }) {
  if (start < zero || end <= start) unsafe()
  const reader = movieReader(data, true)
  const roots = reader.parse(0, data.length)
  if (roots.some(box => !['mvhd', 'trak', 'udta', 'free'].includes(box.type))) unsafe()
  const extents: Extent[] = []
  const presentation = checkStreams(reader, { roots, extents })
  if (presentation.jitter !== zero && (!repaired || presentation.audio !== undefined)) unsafe()
  checkPartition(extents, { start, end })
  return presentation
}

function checkPartition(extents: Extent[], { start, end }: Extent) {
  extents.sort((left, right) => Number(left.start - right.start))
  let cursor = start
  for (const extent of extents) {
    if (extent.start !== cursor) unsafe()
    cursor = extent.end
  }
  if (cursor !== end) unsafe()
}
