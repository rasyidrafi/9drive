import { unsafe } from './validate-io.js'
import { movieReader } from './validate-mp4.js'
import { maxDurationSeconds, maxFrameRecords } from './video-policy.js'

type Reader = ReturnType<typeof movieReader>
type Box = ReturnType<Reader['parse']>[number]
const header = 8
const word = 4
const nanoseconds = 1_000_000_000n
const milliseconds = 1000n
const narrowSize = 24
const wideSize = 36
const scaleOffset = 12
const durationOffset = 16
const trackOffset = 20
const wideDuration = 24
const versionOne = 0x01000000
const modulus = 4_294_967_296n
const zero = 0n
const one = 1n
const jitterDivisor = 4000
const percent = 100

function unique(boxes: Box[], type: string) {
  const found = boxes.filter(box => box.type === type)
  if (found.length !== 1) unsafe()
  return found[0]
}

function totalTicks(reader: Reader, media: Box[]) {
  const info = reader.children(unique(media, 'minf'))
  const tables = reader.children(unique(info, 'stbl'))
  const box = unique(tables, 'stts')
  const bytes = reader.data.subarray(box.data, box.end)
  if (bytes.readUInt32BE() !== 0 || bytes.length !== (1 + bytes.readUInt32BE(word)) * header) unsafe()
  let ticks = zero
  for (let pos = header; pos < bytes.length; pos += header) {
    ticks += BigInt(bytes.readUInt32BE(pos)) * BigInt(bytes.readUInt32BE(pos + word))
  }
  return ticks
}

function widen(data: Buffer, { ancestors, ticks }: { ancestors: Box[]; ticks: bigint }) {
  for (const box of ancestors) {
    const pos = box.data - header
    if (data.readUInt32BE(pos) !== box.end - pos) unsafe()
    data.writeUInt32BE(box.end - pos + wideSize - narrowSize, pos)
  }
  const mdhd = ancestors.at(-1) ?? unsafe()
  const bytes = data.subarray(mdhd.data, mdhd.end)
  const wide = Buffer.alloc(wideSize)
  wide.writeUInt32BE(versionOne)
  wide.writeBigUInt64BE(BigInt(bytes.readUInt32BE(word)), word)
  wide.writeBigUInt64BE(BigInt(bytes.readUInt32BE(header)), scaleOffset)
  wide.writeUInt32BE(Number(nanoseconds), trackOffset)
  wide.writeBigUInt64BE(ticks, wideDuration)
  bytes.copy(wide, wideSize - word, narrowSize - word)
  return Buffer.concat([data.subarray(0, mdhd.data), wide, data.subarray(mdhd.end)])
}

// WHY: Some muxers store nanosecond durations modulo 2^32. Only reconstruct the
// WHY: single video clock when every short header agrees with the sample table.
export function decodeClock(data: Buffer) {
  const reader = movieReader(data, true)
  const roots = reader.parse(0, data.length)
  const tracks = roots.filter(item => item.type === 'trak')
  if (tracks.length !== 1) return data
  const track = reader.children(tracks[0])
  const mdia = unique(track, 'mdia')
  const media = reader.children(mdia)
  const mdhd = unique(media, 'mdhd')
  const clock = data.subarray(mdhd.data, mdhd.end)
  if (clock.length !== narrowSize || clock.readUInt32BE() !== 0 || !track.some(item => item.type === 'edts')) return data
  return alignClock(reader, { roots, track, media, mdia, mdhd, clock, trackBox: tracks[0] })
}

type Layout = { roots: Box[]; track: Box[]; media: Box[]; mdia: Box; mdhd: Box; clock: Buffer; trackBox: Box }
function alignClock(reader: Reader, { roots, track, media, mdia, mdhd, clock, trackBox }: Layout) {
  const { data } = reader
  const scale = BigInt(clock.readUInt32BE(scaleOffset))
  const ticks = totalTicks(reader, media)
  const short = BigInt(clock.readUInt32BE(durationOffset))
  if (!scale || !ticks || ticks % modulus !== short || ticks > scale * BigInt(maxDurationSeconds)) unsafe()
  if (ticks >= modulus && scale !== nanoseconds) unsafe()
  const movie = unique(roots, 'mvhd')
  const tkhd = unique(track, 'tkhd')
  const edit = unique(reader.children(unique(track, 'edts')), 'elst')
  if (!standardClocks(data, { movie, tkhd, edit })) return data
  adjustDurations(data, { scale, short, ticks, positions: [movie.data + durationOffset, tkhd.data + trackOffset, edit.data + header] })
  return ticks < modulus ? data : widen(data, { ancestors: [trackBox, mdia, mdhd], ticks })
}

function adjustDurations(data: Buffer, { scale, short, ticks, positions }: {
  scale: bigint; short: bigint; ticks: bigint; positions: number[]
}) {
  const floor = short * milliseconds / scale
  const ceil = (short * milliseconds + scale - one) / scale
  const full = (ticks * milliseconds + scale - one) / scale
  for (const pos of positions) {
    const duration = BigInt(data.readUInt32BE(pos))
    if (duration !== floor && duration !== ceil) unsafe()
  }
  for (const pos of positions) data.writeUInt32BE(Number(full), pos)
}

function standardClocks(data: Buffer, { movie, tkhd, edit }: { movie: Box; tkhd: Box; edit: Box }) {
  if (movie.end - movie.data < durationOffset + word || tkhd.end - tkhd.data < trackOffset + word || edit.end - edit.data < header + word) unsafe()
  return data[movie.data] === 0 && data[tkhd.data] === 0 && data[edit.data] === 0 &&
    data.readUInt32BE(movie.data + scaleOffset) === Number(milliseconds)
}

function* expand(table: Buffer) {
  for (let pos = header; pos < table.length; pos += header) {
    const value = table[0] === 0 ? table.readUInt32BE(pos + word) : table.readInt32BE(pos + word)
    for (let count = table.readUInt32BE(pos); count > 0; count--) yield value
  }
}

// WHY: B-frames reorder decode durations. Compare actual presentation order and
// WHY: bound rounding to 0.25 ms and at most 1% of each frame, without dropping samples.
export function verifyVariableClock({ samples, scale, start, stts, offsets }: {
  samples: number; scale: bigint; start: bigint; stts: Buffer; offsets: Buffer
}) {
  if (samples > maxFrameRecords) unsafe()
  const pts = new Float64Array(samples)
  const lengths = new Float64Array(samples)
  const shifts = expand(offsets)
  let elapsed = 0
  let index = 0
  for (const length of expand(stts)) {
    const offset = shifts.next().value ?? unsafe()
    pts.set([elapsed + offset - Number(start)], index)
    lengths.set([length], index++)
    elapsed += length
  }
  if (!Number.isSafeInteger(elapsed) || index !== samples) unsafe()
  checkGaps({ elapsed, pts, lengths, scale })
}

function checkGaps({ elapsed, pts, lengths, scale }: { elapsed: number; pts: Float64Array; lengths: Float64Array; scale: bigint }) {
  const at = (index: number) => pts.at(index) ?? unsafe()
  const order = Uint32Array.from(pts.keys()).sort((left, right) => at(left) - at(right))
  if (at(order[0]) !== 0) unsafe()
  const tolerance = Number(scale) / jitterDivisor
  for (const [index, slot] of order.entries()) {
    const next = index + 1 === order.length ? elapsed : at(order[index + 1])
    const length = lengths.at(slot) ?? unsafe()
    const gap = next - at(slot)
    if (gap <= 0 || Math.abs(gap - length) > Math.min(tolerance, length / percent)) unsafe()
  }
}
