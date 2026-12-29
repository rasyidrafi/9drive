import { progressiveField, audioEntries, videoEntries } from './video-policy.js'
import { unsafe } from './validate-io.js'

/* WHY: ffprobe does not expose every metadata/auxiliary box. Unknown boxes
 * cannot safely be discarded, so accept only an independently parsed subset. */
type Box = { type: string; data: number; end: number }
type Relocation = { start: bigint; end: bigint; delta: bigint }
type MovieReader = ReturnType<typeof movieReader>
export type MovieFacts = { tracks: number; tags: Record<string, string> }

const BOX_TYPE_OFFSET = 4
const BOX_HEADER_BYTES = 8
const EXTENDED_BOX_HEADER_BYTES = 16
const EXTENDED_BOX_SIZE_MARKER = 1n
const BOX_EXTENDS_TO_PARENT_END = 0n
const MAX_BOX_COUNT = 20_000
const FULL_BOX_HEADER_BYTES = 4
const COUNTED_BOX_HEADER_BYTES = 8
const TRACK_BOX = 'trak'
const USER_DATA_BOX = 'udta'
const EDIT_CONTAINER = 'edts'
const MEDIA_CONTAINER = 'mdia'
const MEDIA_INFO_CONTAINER = 'minf'
const DATA_INFO_CONTAINER = 'dinf'
const DATA_REFERENCE_BOX = 'dref'
const SAMPLE_TABLE = 'stbl'
const SAMPLE_DESCRIPTION = 'stsd'
const EDIT_LIST = 'elst'
const COLOR_BOX = 'colr'
const ITEM_LIST = 'ilst'
const METADATA_BOX = 'meta'

function readBox(data: Buffer, { pos, end }: { pos: number; end: number }): Box {
  if (pos + BOX_HEADER_BYTES > end) unsafe()
  let size = BigInt(data.readUInt32BE(pos))
  let header = BOX_HEADER_BYTES
  if (size === EXTENDED_BOX_SIZE_MARKER) {
    if (pos + EXTENDED_BOX_HEADER_BYTES > end) unsafe()
    size = data.readBigUInt64BE(pos + BOX_HEADER_BYTES)
    header = EXTENDED_BOX_HEADER_BYTES
  } else if (size === BOX_EXTENDS_TO_PARENT_END) size = BigInt(end - pos)
  if (size < BigInt(header) || size > BigInt(end - pos)) unsafe()
  return { type: data.toString('latin1', pos + BOX_TYPE_OFFSET, pos + BOX_HEADER_BYTES), data: pos + header, end: pos + Number(size) }
}

export function movieReader(data: Buffer, exact = false) {
  let boxCount = 0
  const parse = (start: number, end: number): Box[] => {
    const result: Box[] = []
    for (let pos = start; pos < end;) {
      if (++boxCount > MAX_BOX_COUNT) unsafe()
      const box = readBox(data, { pos, end })
      if (exact && data.readUInt32BE(pos) === 0) unsafe()
      result.push(box)
      pos = box.end
    }
    return result
  }
  const children = (box: Box, skip = 0) => {
    if (box.data + skip > box.end) unsafe()
    return parse(box.data + skip, box.end)
  }
  return { data, parse, children }
}

function ofType(boxes: Box[], type: string) {
  return boxes.filter(box => box.type === type)
}

function checkBoxes(boxes: Box[], schema: { allowed: string[]; required: string[] }) {
  if (boxes.some(box => !schema.allowed.includes(box.type))) unsafe()
  for (const type of schema.required) if (ofType(boxes, type).length !== 1) unsafe()
}

function one(boxes: Box[], type: string) {
  return boxes.find(box => box.type === type) ?? unsafe()
}

const EDIT_ENTRY_BYTES = { version0: 12, version1: 20 }
const EDIT_RATE_INTEGER_FROM_END = 4

function checkEditList({ data, children }: MovieReader, edit: Box) {
  const entries = children(edit)
  checkBoxes(entries, { allowed: [EDIT_LIST], required: [EDIT_LIST] })
  const list = entries[0]
  const length = list.end - list.data
  if (length < COUNTED_BOX_HEADER_BYTES) unsafe()
  const version = data[list.data]
  const entryBytes = version === 0 ? EDIT_ENTRY_BYTES.version0 : version === 1 ? EDIT_ENTRY_BYTES.version1 : 0
  if (entryBytes === 0 || data.readUInt32BE(list.data + FULL_BOX_HEADER_BYTES) !== 1 || length !== COUNTED_BOX_HEADER_BYTES + entryBytes ||
    data.readInt16BE(list.end - EDIT_RATE_INTEGER_FROM_END) !== 1 || data.readInt16BE(list.end - 2) !== 0) unsafe()
}

function checkSingleEntryHeader(data: Buffer, box: Box) {
  if (box.end - box.data < COUNTED_BOX_HEADER_BYTES || data.readUInt32BE(box.data + FULL_BOX_HEADER_BYTES) !== 1) unsafe()
}

export function checkDataReference({ data, children }: MovieReader, container: Box) {
  const refs = children(container)
  checkBoxes(refs, { allowed: [DATA_REFERENCE_BOX], required: [DATA_REFERENCE_BOX] })
  const ref = one(refs, DATA_REFERENCE_BOX)
  checkSingleEntryHeader(data, ref)
  const urls = children(ref, COUNTED_BOX_HEADER_BYTES)
  if (urls.length !== 1 || urls[0].type !== 'url ' || urls[0].end - urls[0].data !== FULL_BOX_HEADER_BYTES ||
    data.readUInt32BE(urls[0].data) !== 1) unsafe()
}

const CHUNK_OFFSETS_32 = 'stco'
const CHUNK_OFFSETS_64 = 'co64'
const CHUNK_OFFSET_BYTES = { narrow: 4, wide: 8 }
const MAX_UINT32 = 0xffffffffn
const SAMPLE_GROUP_TYPES = ['sgpd', 'sbgp']
const OPTIONAL_SAMPLE_TABLE_BOXES = ['ctts', 'stss', 'sdtp', ...SAMPLE_GROUP_TYPES]

function isChunkOffsetBox(box: Box) {
  return box.type === CHUNK_OFFSETS_32 || box.type === CHUNK_OFFSETS_64
}

function checkChunkOffsetTable(data: Buffer, { offsets, step }: { offsets: Box; step: number }) {
  if (offsets.end - offsets.data < COUNTED_BOX_HEADER_BYTES || data.readUInt32BE(offsets.data) !== 0 ||
    data.readUInt32BE(offsets.data + FULL_BOX_HEADER_BYTES) * step !== offsets.end - offsets.data - COUNTED_BOX_HEADER_BYTES) unsafe()
}

function relocateChunkOffsets(data: Buffer, { offsets, relocation }: { offsets: Box; relocation: Relocation }) {
  /* WHY: Only a structurally identified chunk table can be rewritten. Every old
   * offset must lie inside the single validated media data box. */
  const narrow = offsets.type === CHUNK_OFFSETS_32
  const step = narrow ? CHUNK_OFFSET_BYTES.narrow : CHUNK_OFFSET_BYTES.wide
  const { start, end, delta } = relocation
  checkChunkOffsetTable(data, { offsets, step })
  for (let cursor = offsets.data + COUNTED_BOX_HEADER_BYTES; cursor < offsets.end; cursor += step) {
    const at = narrow ? BigInt(data.readUInt32BE(cursor)) : data.readBigUInt64BE(cursor)
    if (at < start || at >= end || (narrow && at + delta > MAX_UINT32)) unsafe()
    if (narrow) data.writeUInt32BE(Number(at + delta), cursor)
    else data.writeBigUInt64BE(at + delta, cursor)
  }
}

const COLOR_TYPE_BYTES = 4
const NCLX_BYTES = 11
const NCLC_BYTES = 10
const VISUAL_SAMPLE_ENTRY_BYTES = 78
const AUDIO_SAMPLE_ENTRY_BYTES = 28
const AUDIO_SAMPLE_ENTRY_VERSION_OFFSET = 8

function checkColor(data: Buffer, color: Box) {
  const length = color.end - color.data
  if (length < COLOR_TYPE_BYTES) unsafe()
  const type = data.toString('ascii', color.data, color.data + COLOR_TYPE_BYTES)
  if ((type === 'nclx' && length !== NCLX_BYTES) || (type === 'nclc' && length !== NCLC_BYTES) || !['nclx', 'nclc'].includes(type)) unsafe()
}

function sampleEntryBoxes({ data, children }: MovieReader, entry: Box) {
  const config = videoEntries.get(entry.type)
  if (config !== undefined) {
    const boxes = children(entry, VISUAL_SAMPLE_ENTRY_BYTES)
    checkBoxes(boxes, { allowed: [config, 'pasp', 'fiel', COLOR_BOX, 'btrt'], required: [config] })
    const fields = boxes.find(box => box.type === 'fiel')
    if (fields && (fields.end - fields.data !== 2 || data.readUInt16BE(fields.data) !== progressiveField)) unsafe()
    for (const color of ofType(boxes, COLOR_BOX)) checkColor(data, color)
    return boxes
  }
  const descriptor = audioEntries.get(entry.type)
  if (descriptor === undefined || entry.end - entry.data < AUDIO_SAMPLE_ENTRY_BYTES ||
    data.readUInt16BE(entry.data + AUDIO_SAMPLE_ENTRY_VERSION_OFFSET) !== 0) unsafe()
  const boxes = children(entry, AUDIO_SAMPLE_ENTRY_BYTES)
  checkBoxes(boxes, { allowed: [descriptor, 'btrt'], required: [descriptor] })
  return boxes
}

function checkSampleDescription(reader: MovieReader, description: Box) {
  checkSingleEntryHeader(reader.data, description)
  const entries = reader.children(description, COUNTED_BOX_HEADER_BYTES)
  if (entries.length !== 1) unsafe()
  const boxes = sampleEntryBoxes(reader, entries[0])
  if (boxes.some(box => ofType(boxes, box.type).length !== 1)) unsafe()
}

function checkSampleTable(reader: MovieReader, { table, relocation }: { table: Box; relocation?: Relocation }) {
  const boxes = reader.children(table)
  const required = [SAMPLE_DESCRIPTION, 'stts', 'stsc', 'stsz']
  checkBoxes(boxes, { allowed: [...required, CHUNK_OFFSETS_32, CHUNK_OFFSETS_64, ...OPTIONAL_SAMPLE_TABLE_BOXES], required })
  const offsets = boxes.filter(isChunkOffsetBox)
  if (offsets.length !== 1 || OPTIONAL_SAMPLE_TABLE_BOXES.some(type => ofType(boxes, type).length > 1)) unsafe()
  if (relocation) relocateChunkOffsets(reader.data, { offsets: offsets[0], relocation })
  for (const group of boxes.filter(box => SAMPLE_GROUP_TYPES.includes(box.type))) {
    if (group.end - group.data < COUNTED_BOX_HEADER_BYTES ||
      reader.data.toString('ascii', group.data + FULL_BOX_HEADER_BYTES, group.data + COUNTED_BOX_HEADER_BYTES) !== 'roll') unsafe()
  }
  checkSampleDescription(reader, one(boxes, SAMPLE_DESCRIPTION))
}

function checkTrack(reader: MovieReader, { track, relocation }: { track: Box; relocation?: Relocation }) {
  const { children } = reader
  const boxes = children(track)
  checkBoxes(boxes, { allowed: ['tkhd', MEDIA_CONTAINER, EDIT_CONTAINER], required: ['tkhd', MEDIA_CONTAINER] })
  const edits = ofType(boxes, EDIT_CONTAINER)
  if (edits.length > 1) unsafe()
  for (const edit of edits) checkEditList(reader, edit)
  const media = children(one(boxes, MEDIA_CONTAINER))
  const mediaTypes = ['mdhd', 'hdlr', MEDIA_INFO_CONTAINER]
  checkBoxes(media, { allowed: mediaTypes, required: mediaTypes })
  const info = children(one(media, MEDIA_INFO_CONTAINER))
  checkBoxes(info, { allowed: ['vmhd', 'smhd', DATA_INFO_CONTAINER, SAMPLE_TABLE], required: [DATA_INFO_CONTAINER, SAMPLE_TABLE] })
  if (info.filter(box => box.type === 'vmhd' || box.type === 'smhd').length !== 1) unsafe()
  checkDataReference(reader, one(info, DATA_INFO_CONTAINER))
  checkSampleTable(reader, { table: one(info, SAMPLE_TABLE), relocation })
}

const TAG_VALUE_HEADER_BYTES = 8
const TAG_LOCALE_OFFSET = 4
const TAG_NAMES: Partial<Record<string, string>> = { '©nam': 'title', '©ART': 'artist', aART: 'album_artist', '©alb': 'album',
  '©day': 'date', '©cmt': 'comment', '©gen': 'genre', '©wrt': 'composer', cprt: 'copyright', desc: 'description',
  ldes: 'synopsis', '©too': 'encoder', '©grp': 'grouping', '©lyr': 'lyrics', '©cpy': 'copyright', '©enc': 'encoded_by', 'keyw': 'keywords', 'tvsh': 'show', 'tvnn': 'network' }

function readTag({ data, children }: MovieReader, item: Box) {
  const values = children(item)
  if (values.length !== 1 || values[0].type !== 'data' || values[0].end - values[0].data < TAG_VALUE_HEADER_BYTES ||
    data.readUInt32BE(values[0].data) !== 1 || data.readUInt32BE(values[0].data + TAG_LOCALE_OFFSET) !== 0) unsafe()
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(values[0].data + TAG_VALUE_HEADER_BYTES, values[0].end))
  } catch { unsafe() }
  if (text.includes('\0')) unsafe()
  return text
}

function readTags(reader: MovieReader, userData: Box[]) {
  const { children } = reader
  const tags = Object.create(null) as Record<string, string>
  for (const box of userData) {
    const userBoxes = children(box)
    checkBoxes(userBoxes, { allowed: [METADATA_BOX], required: [METADATA_BOX] })
    const metadata = children(one(userBoxes, METADATA_BOX), FULL_BOX_HEADER_BYTES)
    const metadataTypes = ['hdlr', ITEM_LIST]
    checkBoxes(metadata, { allowed: metadataTypes, required: metadataTypes })
    for (const item of children(one(metadata, ITEM_LIST))) {
      const name = TAG_NAMES[item.type]
      if (name === undefined || name === '' || Object.hasOwn(tags, name)) unsafe()
      Object.defineProperty(tags, name, { value: readTag(reader, item), enumerable: true, writable: true, configurable: true })
    }
  }
  return tags
}

export function inspectMoov(data: Buffer, relocation?: Relocation): MovieFacts {
  const reader = movieReader(data)
  const roots = reader.parse(0, data.length)
  checkBoxes(roots, { allowed: ['mvhd', TRACK_BOX, USER_DATA_BOX, 'free'], required: ['mvhd'] })
  const userData = ofType(roots, USER_DATA_BOX)
  if (userData.length > 1) unsafe()
  const tracks = ofType(roots, TRACK_BOX)
  if (tracks.length === 0 || tracks.length > 2) unsafe()
  for (const track of tracks) checkTrack(reader, { track, relocation })
  const tags = readTags(reader, userData)
  return { tracks: tracks.length, tags }
}

// WHY: Relocate sample offsets for forward-only source decoding, never for output acceptance.
export function relocateForDecode(data: Buffer, relocation: Relocation) {
  const { parse, children } = movieReader(data)
  for (const track of ofType(parse(0, data.length), 'trak')) {
    const media = one(children(track), 'mdia')
    const info = one(children(media), 'minf')
    const table = one(children(info), 'stbl')
    const tables = children(table).filter(isChunkOffsetBox)
    if (tables.length !== 1) unsafe()
    relocateChunkOffsets(data, { offsets: tables[0], relocation })
  }
}
