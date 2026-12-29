import { Readable } from 'node:stream'
import { open, range } from '../compression/validate-io.js'
import { checkDataReference, inspectMoov, movieReader } from '../compression/validate-mp4.js'
import { maxMovieHeaderBytes, movieBrands } from '../compression/video-policy.js'
import type { Asset } from '../compression/validate.js'

type Box = ReturnType<ReturnType<typeof movieReader>['parse']>[number]
type Extent = { start: bigint; end: bigint }
const wordBytes = 4
const boxHeaderBytes = 8
const sampleRunBytes = 12
const mdhdExpansionBytes = 12
const versionOne = 0x01000000
const unitRate = 0x10000
const zero = 0n
const bigOne = 1n
const boxHeaderWide = BigInt(boxHeaderBytes)
const wrapCount = 12n
const wordBits = 32n
const wrapModulus = bigOne << wordBits
const wraps = wrapCount * wrapModulus
const maxFrames = 200_000
const wordMax = 0xffff_ffffn
const narrowClockBytes = 20
const clockScaleOffset = 12
const clockDurationOffset = 16
const narrowMediaHeaderBytes = 24
const wideMediaHeaderBytes = 36
const trackDurationOffset = 20
const trackFlagMask = 0xfffffff0
const enabledMovieFlags = 3
const handlerBytes = 12
const referenceOffset = 6
const editBytes = 20
const editRateOffset = 16
const editStartOffset = 12
const wideModificationOffset = 12
const wideScaleOffset = 20
const wideDurationOffset = 24
const wideLanguageOffset = 32
const narrowLanguageOffset = 20
const maxResizableBox = 0xfffffff3
const millisecondsPerSecond = 1000n
const minimumHeaderMs = 289n
const maximumHeaderMs = 290n
const maxTopBoxes = 32
const extendedHeaderWide = 16n
const maxFtypBytes = 1024n

class UnsupportedMovie extends Error {}
function invalid(): never { throw new UnsupportedMovie('Unsupported BMFF recovery') }
function requireValue(condition: unknown): asserts condition { if (!Boolean(condition)) invalid() }
function one<T extends { type: string }>(boxes: T[], type: string): T {
  const matches = boxes.filter(box => box.type === type)
  requireValue(matches.length === 1)
  return matches[0]
}
function fields(boxes: Box[], allowed: string[]) {
  requireValue(boxes.every(box => allowed.includes(box.type)) && new Set(boxes.map(box => box.type)).size === boxes.length)
  return boxes
}
function bytes(data: Buffer, box: Box) { return data.subarray(box.data, box.end) }
function table(data: Buffer, { box, width, signed = false }: { box: Box; width: number; signed?: boolean }) {
  const content = bytes(data, box)
  requireValue(content.length >= boxHeaderBytes && (content.readUInt32BE(0) === 0 || (signed && content.readUInt32BE(0) === versionOne)))
  const count = content.readUInt32BE(wordBytes)
  requireValue(count * width === content.length - boxHeaderBytes)
  return content
}
function clock(data: Buffer, box: Box) {
  const content = bytes(data, box)
  requireValue(content.length >= narrowClockBytes && content.readUInt32BE(0) === 0)
  const scale = BigInt(content.readUInt32BE(clockScaleOffset))
  const duration = BigInt(content.readUInt32BE(clockDurationOffset))
  requireValue(scale > zero && duration > zero)
  return { scale, duration }
}
function withinTick(duration: bigint, { scale, ticks, mediaScale }: { scale: bigint; ticks: bigint; mediaScale: bigint }) {
  const difference = duration * mediaScale - ticks * scale
  return difference > -mediaScale && difference < mediaScale
}
function compositionOffsets(data: Buffer, { boxes, frames }: { boxes: Box[]; frames: number }) {
  const offsets: bigint[] = []
  const ctts = boxes.find(box => box.type === 'ctts')
  if (!ctts) return new Array<bigint>(frames).fill(zero)
  const composition = table(data, { box: ctts, width: boxHeaderBytes, signed: true })
  for (let pos = boxHeaderBytes; pos < composition.length; pos += boxHeaderBytes) {
    const count = composition.readUInt32BE(pos)
    const offset = BigInt(composition[0] === 0 ? composition.readUInt32BE(pos + wordBytes) : composition.readInt32BE(pos + wordBytes))
    requireValue(count > 0 && count <= frames - offsets.length)
    for (let index = 0; index < count; index++) offsets.push(offset)
  }
  requireValue(offsets.length === frames)
  return offsets
}
function presentationStart(durations: bigint[], { offsets, total }: { offsets: bigint[]; total: bigint }) {
  let dts = zero
  const presentation = durations.map((duration, index) => {
    const offset = offsets.at(index)
    requireValue(offset !== undefined)
    const start = dts + offset
    dts += duration
    return { start, end: start + duration }
  }).sort((left, right) => left.start < right.start ? -1 : left.start > right.start ? 1 : 0)
  const start = presentation[0].start
  requireValue(start >= zero)
  let end = start
  for (const frame of presentation) {
    // WHY: The decode durations also prove that the presented intervals form a complete partition.
    requireValue(frame.start === end)
    end = frame.end
  }
  requireValue(end - start === total)
  return start
}
function timing(data: Buffer, boxes: Box[]) {
  const stts = table(data, { box: one(boxes, 'stts'), width: boxHeaderBytes })
  const durations: bigint[] = []
  let total = zero
  for (let pos = boxHeaderBytes; pos < stts.length; pos += boxHeaderBytes) {
    const count = stts.readUInt32BE(pos)
    const delta = BigInt(stts.readUInt32BE(pos + wordBytes))
    requireValue(count > 0 && count <= maxFrames - durations.length && delta > zero)
    for (let index = 0; index < count; index++) durations.push(delta)
    total += BigInt(count) * delta
  }
  requireValue(durations.length > 0)
  const offsets = compositionOffsets(data, { boxes, frames: durations.length })
  return { start: presentationStart(durations, { offsets, total }), total, frames: durations.length }
}
function sampleSizes(data: Buffer, { boxes, frames }: { boxes: Box[]; frames: number }) {
  const sizes = bytes(data, one(boxes, 'stsz'))
  requireValue(sizes.length >= sampleRunBytes && sizes.readUInt32BE(0) === 0 && sizes.readUInt32BE(boxHeaderBytes) === frames)
  const fixed = sizes.readUInt32BE(wordBytes)
  requireValue(sizes.length === sampleRunBytes + (fixed ? 0 : frames * wordBytes))
  return (first: number, count: number) => {
    requireValue(count > 0 && first + count <= frames)
    let length = zero
    for (let index = 0; index < count; index++) {
      const size = fixed || sizes.readUInt32BE(sampleRunBytes + (first + index) * wordBytes)
      requireValue(size > 0)
      length += BigInt(size)
    }
    return length
  }
}
function chunkMapping(runs: Buffer, chunks: number) {
  const runCount = runs.readUInt32BE(wordBytes)
  requireValue(runCount > 0 && runCount <= chunks)
  let run = 0
  let count = 0
  let next = 1
  return (chunk: number) => {
    if (chunk === next) {
      const pos = boxHeaderBytes + run * sampleRunBytes
      count = runs.readUInt32BE(pos + wordBytes)
      requireValue(count > 0 && runs.readUInt32BE(pos + boxHeaderBytes) === 1)
      run++
      next = run < runCount ? runs.readUInt32BE(pos + sampleRunBytes) : chunks + 1
      requireValue(next > chunk && next <= chunks + 1 && (run === runCount || next <= chunks))
    }
    return count
  }
}
function checkSyncSamples(data: Buffer, { boxes, frames }: { boxes: Box[]; frames: number }) {
  const sync = boxes.find(box => box.type === 'stss')
  if (!sync) return
  const syncSamples = table(data, { box: sync, width: wordBytes })
  let previous = 0
  for (let pos = boxHeaderBytes; pos < syncSamples.length; pos += wordBytes) {
    const value = syncSamples.readUInt32BE(pos)
    requireValue(value > previous && value <= frames)
    previous = value
  }
  requireValue(syncSamples.length > boxHeaderBytes && syncSamples.readUInt32BE(boxHeaderBytes) === 1)
}
function checkPartition(extents: Extent[], media: Extent) {
  extents.sort((left, right) => left.start < right.start ? -1 : left.start > right.start ? 1 : 0)
  let cursor = media.start
  for (const extent of extents) { requireValue(extent.start === cursor); cursor = extent.end }
  requireValue(cursor === media.end)
}
function chunkOffsets(data: Buffer, boxes: Box[]) {
  const offsetsBox = boxes.filter(box => box.type === 'stco' || box.type === 'co64')
  requireValue(offsetsBox.length === 1)
  const width = offsetsBox[0].type === 'stco' ? wordBytes : boxHeaderBytes
  return { offsets: table(data, { box: offsetsBox[0], width }), width }
}
function partition(data: Buffer, { boxes, media, frames }: { boxes: Box[]; media: Extent; frames: number }) {
  const size = sampleSizes(data, { boxes, frames })
  const { offsets, width } = chunkOffsets(data, boxes)
  const chunks = offsets.readUInt32BE(wordBytes)
  requireValue(chunks > 0 && chunks <= frames)
  const mapping = chunkMapping(table(data, { box: one(boxes, 'stsc'), width: sampleRunBytes }), chunks)
  const extents: Extent[] = []
  let sample = 0
  for (let chunk = 1; chunk <= chunks; chunk++) {
    const count = mapping(chunk)
    const length = size(sample, count)
    sample += count
    const pos = boxHeaderBytes + (chunk - 1) * width
    const start = width === wordBytes ? BigInt(offsets.readUInt32BE(pos)) : offsets.readBigUInt64BE(pos)
    extents.push({ start, end: start + length })
  }
  requireValue(sample === frames)
  checkPartition(extents, media)
  checkSyncSamples(data, { boxes, frames })
  return { offsets, width }
}

type Reader = ReturnType<typeof movieReader>
function videoTable(reader: Reader, mdia: Box[]) {
  const body = reader.data
  const handler = bytes(body, one(mdia, 'hdlr'))
  requireValue(handler.length >= handlerBytes && handler.toString('latin1', boxHeaderBytes, handlerBytes) === 'vide')
  const minf = fields(reader.children(one(mdia, 'minf')), ['vmhd', 'dinf', 'stbl'])
  one(minf, 'vmhd')
  checkDataReference(reader, one(minf, 'dinf'))
  const stbl = fields(reader.children(one(minf, 'stbl')), ['stsd', 'stts', 'ctts', 'stsc', 'stsz', 'stco', 'co64', 'stss'])
  const stsd = one(stbl, 'stsd')
  requireValue(bytes(body, stsd).readUInt32BE(0) === 0 && bytes(body, stsd).readUInt32BE(wordBytes) === 1)
  const entries = reader.children(stsd, boxHeaderBytes)
  requireValue(entries.length === 1 && entries[0].type === 'avc1' && bytes(body, entries[0]).readUInt16BE(referenceOffset) === 1)
  return stbl
}
function readMovie(header: Buffer, repaired: boolean) {
  const rootSize = header.readUInt32BE(0)
  requireValue(rootSize === header.length && rootSize >= boxHeaderBytes && header.toString('latin1', wordBytes, boxHeaderBytes) === 'moov')
  const body = header.subarray(boxHeaderBytes)
  requireValue(inspectMoov(body).tracks === 1)
  const reader = movieReader(body, true)
  const root = fields(reader.parse(0, body.length), repaired ? ['mvhd', 'trak', 'udta'] : ['mvhd', 'trak', 'udta', 'free'])
  const movie = clock(body, one(root, 'mvhd'))
  const trackBox = one(root, 'trak')
  const track = fields(reader.children(trackBox), ['tkhd', 'edts', 'mdia'])
  const tkhd = bytes(body, one(track, 'tkhd'))
  requireValue(tkhd.length >= narrowMediaHeaderBytes && (tkhd.readUInt32BE(0) & trackFlagMask) === 0 && (tkhd.readUInt32BE(0) & enabledMovieFlags) === enabledMovieFlags)
  const trackDuration = BigInt(tkhd.readUInt32BE(trackDurationOffset))
  const mediaBox = one(track, 'mdia')
  const mdia = fields(reader.children(mediaBox), ['mdhd', 'hdlr', 'minf'])
  const mdhdBox = one(mdia, 'mdhd')
  const mdhd = bytes(body, mdhdBox)
  const mediaClock = clock(body, mdhdBox)
  requireValue(mdhd.length === narrowMediaHeaderBytes)
  const stbl = videoTable(reader, mdia)
  return { body, reader, root, movie, trackBox, track, tkhd, trackDuration, mediaBox, mdhdBox, mdhd, mediaClock, stbl }
}
type ParsedMovie = ReturnType<typeof readMovie>
function validateShortHeaders({ movie, trackDuration, mediaClock, editDuration }: {
  movie: ParsedMovie['movie']; trackDuration: bigint; mediaClock: ParsedMovie['mediaClock']; editDuration: bigint
}) {
  const shortClock = { scale: movie.scale, ticks: mediaClock.duration, mediaScale: mediaClock.scale }
  requireValue(trackDuration === movie.duration && editDuration === movie.duration && withinTick(movie.duration, shortClock))
  // WHY: Restrict this adapter to the observed short header, not unrelated duration errors.
  requireValue(movie.duration * millisecondsPerSecond >= minimumHeaderMs * movie.scale && movie.duration * millisecondsPerSecond <= maximumHeaderMs * movie.scale)
}
function validateTimeline({ body, reader, movie, track, trackDuration, mediaClock, stbl }: ParsedMovie) {
  const time = timing(body, stbl)
  requireValue(time.total >= wraps && time.total < wraps + wrapModulus && time.total - wraps === mediaClock.duration)
  const editBox = one(track, 'edts')
  const edit = bytes(body, one(fields(reader.children(editBox), ['elst']), 'elst'))
  requireValue(edit.length === editBytes && edit.readUInt32BE(0) === 0 && edit.readUInt32BE(wordBytes) === 1 && edit.readUInt32BE(editRateOffset) === unitRate)
  const editDuration = BigInt(edit.readUInt32BE(boxHeaderBytes))
  const editStart = BigInt(edit.readInt32BE(editStartOffset))
  requireValue(editStart === time.start)
  validateShortHeaders({ movie, trackDuration, mediaClock, editDuration })
  const duration = (time.total * movie.scale + mediaClock.scale - bigOne) / mediaClock.scale
  requireValue(duration > zero && duration <= wordMax && withinTick(duration, { scale: movie.scale, ticks: time.total, mediaScale: mediaClock.scale }))
  return { time, edit, duration }
}
function relocateOffsets(offsets: Buffer, { width, offsetDelta }: { width: number; offsetDelta: bigint }) {
  for (let pos = boxHeaderBytes; pos < offsets.length; pos += width) {
    const value = (width === wordBytes ? BigInt(offsets.readUInt32BE(pos)) : offsets.readBigUInt64BE(pos)) + offsetDelta
    requireValue(width !== wordBytes || value <= wordMax)
    if (width === wordBytes) offsets.writeUInt32BE(Number(value), pos)
    else offsets.writeBigUInt64BE(value, pos)
  }
}
function writeHeader(header: Buffer, { parsed, total }: { parsed: ParsedMovie; total: bigint }) {
  const { body, trackBox, mediaBox, mdhdBox, mdhd, mediaClock } = parsed
  // WHY: Only these three ordinary-sized ancestors are enlarged by the v1 mdhd.
  for (const box of [trackBox, mediaBox, mdhdBox]) {
    const pos = box.data - boxHeaderBytes
    requireValue(pos >= 0 && body.readUInt32BE(pos) === box.end - pos && body.readUInt32BE(pos) <= maxResizableBox)
    body.writeUInt32BE(body.readUInt32BE(pos) + mdhdExpansionBytes, pos)
  }
  const wide = Buffer.alloc(wideMediaHeaderBytes)
  wide.writeUInt32BE(versionOne, 0)
  wide.writeBigUInt64BE(BigInt(mdhd.readUInt32BE(wordBytes)), wordBytes)
  wide.writeBigUInt64BE(BigInt(mdhd.readUInt32BE(boxHeaderBytes)), wideModificationOffset)
  wide.writeUInt32BE(Number(mediaClock.scale), wideScaleOffset)
  wide.writeBigUInt64BE(total, wideDurationOffset)
  mdhd.copy(wide, wideLanguageOffset, narrowLanguageOffset, narrowMediaHeaderBytes)
  const result = Buffer.concat([header.subarray(0, boxHeaderBytes + mdhdBox.data), wide, header.subarray(boxHeaderBytes + mdhdBox.end)])
  result.writeUInt32BE(result.length, 0)
  return result
}
function rebuild(header: Buffer, { media, offsetDelta, repaired }: { media: Extent; offsetDelta: bigint; repaired: boolean }) {
  const parsed = readMovie(header, repaired)
  const { time, edit, duration } = validateTimeline(parsed)
  const { offsets, width } = partition(parsed.body, { boxes: parsed.stbl, media, frames: time.frames })
  bytes(parsed.body, one(parsed.root, 'mvhd')).writeUInt32BE(Number(duration), clockDurationOffset)
  parsed.tkhd.writeUInt32BE(Number(duration), trackDurationOffset)
  edit.writeUInt32BE(Number(duration), boxHeaderBytes)
  relocateOffsets(offsets, { width, offsetDelta })
  const result = writeHeader(header, { parsed, total: time.total })
  return { header: result, frames: time.frames, durationMs: Number(time.total) * Number(millisecondsPerSecond) / Number(parsed.mediaClock.scale) }
}

type TopBox = { type: string; start: bigint; end: bigint; data: bigint; repaired?: boolean }
function isRepairableTopBox({ type, header, boxes, remaining }: { type: string; header: bigint; boxes: TopBox[]; remaining: bigint }) {
  return type === 'moov' && header === boxHeaderWide && boxes[0]?.type === 'ftyp' &&
    boxes.filter(box => box.type === 'mdat').length === 1 && !boxes.some(box => box.type === 'moov') &&
    remaining <= BigInt(maxMovieHeaderBytes)
}
async function readTopBox(asset: Asset, { pos, boxes, signal }: { pos: bigint; boxes: TopBox[]; signal: AbortSignal }): Promise<TopBox> {
  requireValue(asset.size - pos >= boxHeaderWide)
  const head = await range(asset, { start: pos, end: pos + boxHeaderWide - bigOne, signal })
  const type = head.toString('latin1', wordBytes, boxHeaderBytes)
  let size = BigInt(head.readUInt32BE(0))
  let header = boxHeaderWide
  if (size === bigOne) {
    requireValue(asset.size - pos >= extendedHeaderWide)
    size = (await range(asset, { start: pos + boxHeaderWide, end: pos + extendedHeaderWide - bigOne, signal })).readBigUInt64BE(0)
    header = extendedHeaderWide
  }
  requireValue(size >= header && ['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide'].includes(type))
  const repaired = size > asset.size - pos
  if (repaired) {
    // WHY: EOF is a candidate extent only for a final ordinary moov following a complete mdat.
    requireValue(isRepairableTopBox({ type, header, boxes, remaining: asset.size - pos }))
    size = asset.size - pos
  }
  return { type, start: pos, end: pos + size, data: pos + header, repaired }
}
async function topBoxes(asset: Asset, signal: AbortSignal) {
  const boxes: TopBox[] = []
  let pos = zero
  while (pos < asset.size) {
    requireValue(boxes.length < maxTopBoxes)
    const box = await readTopBox(asset, { pos, boxes, signal })
    boxes.push(box)
    pos = box.end
  }
  return boxes
}
type SourceRange = { start: bigint; end: bigint; signal: AbortSignal }
async function* sourceChunks(source: Asset, { start, end, signal }: SourceRange): AsyncGenerator<Buffer> {
  const stream = await open(source, { start, end: end - bigOne, signal })
  let count = zero
  const abort = () => stream.destroy(new Error('Recovery cancelled'))
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    for await (const chunk of stream) {
      signal.throwIfAborted()
      requireValue(Buffer.isBuffer(chunk))
      count += BigInt(chunk.length)
      requireValue(count <= end - start)
      yield chunk
    }
    requireValue(count === end - start)
  } finally { signal.removeEventListener('abort', abort); stream.destroy() }
}
type ViewPart = { start: bigint; end: bigint; source: bigint }
async function* viewChunks(source: Asset, { parts, header, first, last, signal }: { parts: ViewPart[]; header: Buffer; first: bigint; last: bigint; signal: AbortSignal }): AsyncGenerator<Buffer> {
  for (const part of parts) {
    const start = first > part.start ? first : part.start
    const end = last + bigOne < part.end ? last + bigOne : part.end
    if (start >= end) continue
    signal.throwIfAborted()
    if (part.source < zero) yield Buffer.from(header.subarray(Number(start - part.start), Number(end - part.start)))
    else yield* sourceChunks(source, { start: part.source + start - part.start, end: part.source + end - part.start, signal })
  }
}
function virtualAsset(source: Asset, { signal, moov, header, insertion }: { signal: AbortSignal; moov: TopBox; header: Buffer; insertion: bigint }): Asset {
  const shift = BigInt(header.length) - (moov.end - moov.start)
  const size = source.size + shift
  const headerEnd = insertion + BigInt(header.length)
  const middleEnd = headerEnd + moov.start - insertion
  const parts = [
    { start: zero, end: insertion, source: zero },
    { start: insertion, end: headerEnd, source: -bigOne },
    { start: headerEnd, end: middleEnd, source: insertion },
    { start: middleEnd, end: size, source: moov.end },
  ]
  return { ...source, size, open(first, last) {
    return Promise.resolve().then(() => {
      requireValue(first >= zero && last >= first && last < size)
      signal.throwIfAborted()
      return Readable.from(viewChunks(source, { parts, header, first, last, signal }))
    })
  } }
}

function validateTopLayout({ ftyp, moov, mdat }: { ftyp: TopBox; moov: TopBox; mdat: TopBox }) {
  requireValue(ftyp.start === zero && ftyp.end >= ftyp.data + boxHeaderWide && ftyp.end - ftyp.start <= maxFtypBytes &&
    moov.data === moov.start + boxHeaderWide && moov.end - moov.start <= BigInt(maxMovieHeaderBytes) && mdat.end > mdat.data)
}
async function buildPlan(source: Asset, signal: AbortSignal) {
  signal.throwIfAborted()
  const boxes = await topBoxes(source, signal)
  const ftyp = one(boxes, 'ftyp')
  const moov = one(boxes, 'moov')
  const mdat = one(boxes, 'mdat')
  requireValue(moov.repaired === true && moov.end === source.size && moov.start > mdat.start)
  validateTopLayout({ ftyp, moov, mdat })
  const brand = (await range(source, { start: ftyp.data, end: ftyp.data + BigInt(wordBytes) - bigOne, signal })).toString('latin1')
  requireValue(movieBrands.includes(brand) || brand === 'qt  ')
  const insertion = ftyp.end
  const input = await range(source, { start: moov.start, end: moov.end - bigOne, signal })
  input.writeUInt32BE(input.length, 0)
  const offsetDelta = BigInt(input.length + mdhdExpansionBytes)
  let result: ReturnType<typeof rebuild>
  try { result = rebuild(input, { media: { start: mdat.data, end: mdat.end }, offsetDelta, repaired: true }) }
  catch { invalid() }
  return { asset: virtualAsset(source, { signal, moov, header: result.header, insertion }), adapter: 'bmff-mdhd-v0-12-wrap', frames: result.frames, durationMs: result.durationMs }
}

export async function planBmffRecovery(source: Asset, signal: AbortSignal): Promise<{ asset: Asset; adapter: string; frames: number; durationMs: number } | null> {
  try { return await buildPlan(source, signal) } catch (error) {
    signal.throwIfAborted()
    if (error instanceof UnsupportedMovie) return null
    throw error
  }
}
