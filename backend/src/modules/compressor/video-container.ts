import type { SkipDetail } from '../compression/skip.js'
import { progressiveField, audioEntries, videoEntries, movieBrands, maxMovieHeaderBytes } from '../compression/video-policy.js'
import { open, type FileHandle } from 'node:fs/promises'

// WHY: Unknown ISO BMFF boxes can contain metadata or tracks FFmpeg would discard.
const MAX_MOOV_BYTES = maxMovieHeaderBytes
const MAX_BOXES = 20_000
const MAX_TRACKS = 8
const BOX_TYPE_OFFSET = 4
const BOX_HEADER_BYTES = 8
const EXTENDED_HEADER_BYTES = 16
const FULL_BOX_BYTES = 4
const COUNTED_BOX_BYTES = 8
const FTYP_BRAND_HEADER_BYTES = 8
const SAMPLE_GROUP_HEADER_BYTES = 8
const TEXT_DATA_HEADER_BYTES = 8
const MAX_FTYP_BYTES = 1024
const MAX_PADDING_BYTES = 1_048_576
const VISUAL_SAMPLE_ENTRY_BYTES = 78
const AUDIO_SAMPLE_ENTRY_BYTES = 28
const AUDIO_VERSION_OFFSET = 8
const ELST_V0_ENTRY_BYTES = 12
const ELST_V1_ENTRY_BYTES = 20
const EDIT_RATE_INTEGER_BYTES_FROM_END = 4
const EDIT_RATE_FRACTION_BYTES_FROM_END = 2
const NCLX_BYTES_WITH_FULL_RANGE = 11
const NCLC_BYTES_WITHOUT_FULL_RANGE = 10
const COLOR_BOX_BYTES = new Map([['nclx', NCLX_BYTES_WITH_FULL_RANGE], ['nclc', NCLC_BYTES_WITHOUT_FULL_RANGE]])
const TEXT_TAGS: Record<string, string> = {
  '©nam': 'title', '©ART': 'artist', aART: 'album_artist', '©alb': 'album',
  '©day': 'date', '©cmt': 'comment', '©gen': 'genre', '©wrt': 'composer',
  cprt: 'copyright', desc: 'description', ldes: 'synopsis', '©too': 'encoder', '©grp': 'grouping', '©lyr': 'lyrics', '©cpy': 'copyright', '©enc': 'encoded_by', 'keyw': 'keywords', 'tvsh': 'show', 'tvnn': 'network',
}

class UnsupportedContainer extends Error {
  readonly detail: SkipDetail
  constructor(detail: SkipDetail) {
    super(detail)
    this.detail = detail
  }
}
function unsupported(detail: SkipDetail = 'VIDEO_CONTAINER'): never { throw new UnsupportedContainer(detail) }

function requiredBox(list: Box[], type: string): Box {
  return list.find(box => box.type === type) ?? unsupported()
}

type Box = { type: string; data: number; end: number }

function boxHeader(buffer: Buffer, { offset, available }: { offset: number; available: number }): Box {
  const readable = Math.min(available, buffer.length - offset)
  if (readable < BOX_HEADER_BYTES) unsupported()
  const shortSize = buffer.readUInt32BE(offset)
  const extended = shortSize === 1
  const headerBytes = extended ? EXTENDED_HEADER_BYTES : BOX_HEADER_BYTES
  let length = shortSize === 0 ? available : shortSize
  if (extended) {
    if (readable < headerBytes) unsupported()
    const large = buffer.readBigUInt64BE(offset + BOX_HEADER_BYTES)
    if (large > BigInt(Number.MAX_SAFE_INTEGER)) unsupported()
    length = Number(large)
  }
  if (length < headerBytes || length > available) unsupported()
  return { type: buffer.toString('latin1', offset + BOX_TYPE_OFFSET, offset + BOX_HEADER_BYTES), data: offset + headerBytes, end: offset + length }
}

function checkTypes(list: Box[], { required, optional = [] }: { required: string[]; optional?: string[] }): void {
  if (list.some(box => !required.includes(box.type) && !optional.includes(box.type))) unsupported('VIDEO_BOX')
  for (const type of required) if (list.filter(box => box.type === type).length !== 1) unsupported()
}

function boxTree(buffer: Buffer) {
  let count = 0
  function children(parent: Pick<Box, 'data' | 'end'>, skip = 0): Box[] {
    if (parent.end - parent.data < skip) unsupported()
    const result: Box[] = []
    for (let offset = parent.data + skip; offset < parent.end;) {
      if (++count > MAX_BOXES) unsupported()
      const box = boxHeader(buffer, { offset, available: parent.end - offset })
      result.push(box)
      offset = box.end
    }
    return result
  }
  return { buffer, children }
}
type BoxTree = ReturnType<typeof boxTree>

function checkEditList({ buffer, children }: BoxTree, edts: Box): void {
  const edits = children(edts)
  checkTypes(edits, { required: ['elst'] })
  const { data, end } = edits[0]
  if (end - data < COUNTED_BOX_BYTES) unsupported('VIDEO_EDIT_LIST')
  const version = buffer.readUInt8(data), count = buffer.readUInt32BE(data + FULL_BOX_BYTES)
  const entrySize = version === 0 ? ELST_V0_ENTRY_BYTES : version === 1 ? ELST_V1_ENTRY_BYTES : 0
  if (!entrySize || count !== 1 || end - data !== COUNTED_BOX_BYTES + entrySize ||
      buffer.readInt16BE(end - EDIT_RATE_INTEGER_BYTES_FROM_END) !== 1 ||
      buffer.readInt16BE(end - EDIT_RATE_FRACTION_BYTES_FROM_END) !== 0) unsupported('VIDEO_EDIT_LIST')
}

function singleEntry({ buffer, children }: BoxTree, box: Box): Box {
  if (box.end - box.data < COUNTED_BOX_BYTES || buffer.readUInt32BE(box.data + FULL_BOX_BYTES) !== 1) unsupported()
  const entries = children(box, COUNTED_BOX_BYTES)
  if (entries.length !== 1) unsupported()
  return entries[0]
}

function checkDataReference(tree: BoxTree, box: Box): void {
  const dinf = tree.children(box)
  checkTypes(dinf, { required: ['dref'] })
  const ref = singleEntry(tree, dinf[0])
  // WHY: A self-contained reference cannot redirect FFmpeg to external media.
  if (ref.type !== 'url ' || ref.end - ref.data !== FULL_BOX_BYTES || tree.buffer.readUInt32BE(ref.data) !== 1) unsupported('VIDEO_REFERENCE')
}

function sampleEntryChildren({ buffer, children }: BoxTree, entry: Box): Box[] {
  const config = videoEntries.get(entry.type)
  if (config !== undefined) {
    const sub = children(entry, VISUAL_SAMPLE_ENTRY_BYTES)
    checkTypes(sub, { required: [config], optional: ['pasp', 'fiel', 'colr', 'btrt'] })
    const fields = sub.find(box => box.type === 'fiel')
    if (fields && (fields.end - fields.data !== 2 || buffer.readUInt16BE(fields.data) !== progressiveField)) unsupported('VIDEO_SAMPLE_ENTRY')
    for (const color of sub.filter(box => box.type === 'colr')) {
      const type = buffer.toString('ascii', color.data, color.data + FULL_BOX_BYTES)
      if (COLOR_BOX_BYTES.get(type) !== color.end - color.data) unsupported('VIDEO_SAMPLE_ENTRY')
    }
    return sub
  }
  const descriptor = audioEntries.get(entry.type)
  if (descriptor === undefined || entry.end - entry.data < AUDIO_SAMPLE_ENTRY_BYTES ||
      buffer.readUInt16BE(entry.data + AUDIO_VERSION_OFFSET) !== 0) unsupported('VIDEO_SAMPLE_ENTRY')
  const sub = children(entry, AUDIO_SAMPLE_ENTRY_BYTES)
  checkTypes(sub, { required: [descriptor], optional: ['btrt'] })
  return sub
}

function checkSampleTable(tree: BoxTree, box: Box): void {
  const table = tree.children(box)
  checkTypes(table, { required: ['stsd', 'stts', 'stsc', 'stsz'], optional: ['ctts', 'stss', 'sdtp', 'stco', 'co64', 'sgpd', 'sbgp'] })
  if (table.filter(part => part.type === 'stco' || part.type === 'co64').length !== 1 ||
      ['ctts', 'stss', 'sdtp', 'sgpd', 'sbgp'].some(type => table.filter(part => part.type === type).length > 1)) unsupported()
  // WHY: Only roll recovery accounts for AAC priming; other groups can carry unhandled timing or metadata.
  for (const group of table.filter(part => part.type === 'sgpd' || part.type === 'sbgp')) {
    if (group.end - group.data < SAMPLE_GROUP_HEADER_BYTES ||
        tree.buffer.toString('ascii', group.data + FULL_BOX_BYTES, group.data + SAMPLE_GROUP_HEADER_BYTES) !== 'roll') unsupported()
  }
  const entry = singleEntry(tree, requiredBox(table, 'stsd'))
  const sub = sampleEntryChildren(tree, entry)
  if (new Set(sub.map(part => part.type)).size !== sub.length) unsupported()
}

function checkTrack(tree: BoxTree, track: Box): void {
  const parts = tree.children(track)
  checkTypes(parts, { required: ['tkhd', 'mdia'], optional: ['edts'] })
  const edits = parts.filter(box => box.type === 'edts')
  if (edits.length > 1) unsupported()
  if (edits.length === 1) checkEditList(tree, edits[0])
  const mdia = tree.children(requiredBox(parts, 'mdia'))
  checkTypes(mdia, { required: ['mdhd', 'hdlr', 'minf'] })
  const minf = tree.children(requiredBox(mdia, 'minf'))
  checkTypes(minf, { required: ['dinf', 'stbl'], optional: ['vmhd', 'smhd'] })
  if (minf.filter(box => box.type === 'vmhd' || box.type === 'smhd').length !== 1) unsupported()
  checkDataReference(tree, requiredBox(minf, 'dinf'))
  checkSampleTable(tree, requiredBox(minf, 'stbl'))
}

function readTag({ buffer, children }: BoxTree, item: Box): string {
  const values = children(item)
  if (values.length !== 1 || values[0].type !== 'data') unsupported('VIDEO_TAG')
  const { data, end } = values[0]
  if (end - data < TEXT_DATA_HEADER_BYTES || buffer.readUInt32BE(data) !== 1 || buffer.readUInt32BE(data + FULL_BOX_BYTES) !== 0) unsupported('VIDEO_TAG')
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(data + TEXT_DATA_HEADER_BYTES, end)) } catch { unsupported('VIDEO_TAG') }
  if (text.includes('\0')) unsupported('VIDEO_TAG')
  return text
}

function readTags(tree: BoxTree, udta: Box): Record<string, string> {
  const tags = new Map<string, string>()
  const userData = tree.children(udta)
  checkTypes(userData, { required: ['meta'] })
  const meta = tree.children(userData[0], FULL_BOX_BYTES)
  checkTypes(meta, { required: ['hdlr', 'ilst'] })
  for (const item of tree.children(requiredBox(meta, 'ilst'))) {
    const key = TEXT_TAGS[item.type]
    if (!key || tags.has(key)) unsupported('VIDEO_TAG')
    tags.set(key, readTag(tree, item))
  }
  return Object.assign(Object.create(null) as Record<string, string>, Object.fromEntries(tags))
}

function inspectMoov(buffer: Buffer): { tags: Record<string, string>; tracks: number } {
  const tree = boxTree(buffer)
  const moov = tree.children({ data: 0, end: buffer.length })
  checkTypes(moov, { required: ['mvhd'], optional: ['trak', 'udta', 'free'] })
  if (moov.some(box => box.type === 'free' && buffer.subarray(box.data, box.end).some(byte => byte !== 0))) unsupported()
  const userData = moov.filter(box => box.type === 'udta')
  if (userData.length > 1) unsupported()
  const tracks = moov.filter(box => box.type === 'trak')
  if (!tracks.length || tracks.length > MAX_TRACKS) unsupported()
  for (const track of tracks) checkTrack(tree, track)
  const tags = userData.length ? readTags(tree, userData[0]) : Object.create(null) as Record<string, string>
  return { tags, tracks: tracks.length }
}
async function readPayload(file: FileHandle, box: Box): Promise<Buffer> {
  const data = Buffer.alloc(box.end - box.data)
  if ((await file.read(data, 0, data.length, box.data)).bytesRead !== data.length) unsupported()
  return data
}

async function readTopLevelBox(file: FileHandle, { offset, remaining }: { offset: number; remaining: number }): Promise<Box> {
  if (remaining < BOX_HEADER_BYTES) unsupported()
  const header = Buffer.alloc(EXTENDED_HEADER_BYTES)
  const { bytesRead } = await file.read(header, 0, Math.min(header.length, remaining), offset)
  const box = boxHeader(header.subarray(0, bytesRead), { offset: 0, available: remaining })
  return { type: box.type, data: offset + box.data, end: offset + box.end }
}

async function checkPadding(file: FileHandle, box: Box): Promise<void> {
  const size = box.end - box.data
  if (size > MAX_PADDING_BYTES) unsupported()
  // WHY: Opaque data inside padding cannot be discarded as empty space.
  if (size && (await readPayload(file, box)).some(byte => byte !== 0)) unsupported()
}

async function checkBrand(file: FileHandle, box: Box): Promise<void> {
  if (box.end - box.data < FTYP_BRAND_HEADER_BYTES) unsupported()
  const data = await readPayload(file, box)
  if (![...movieBrands, 'qt  '].includes(data.toString('ascii', 0, FULL_BOX_BYTES))) unsupported('VIDEO_BRAND')
}

async function checkTopLevelPadding(file: FileHandle, box: Box): Promise<void> {
  if (!['free', 'skip', 'wide'].includes(box.type)) unsupported()
  await checkPadding(file, box)
}

function requiredMovie(moov: Buffer | undefined, seen: Set<string>): Buffer {
  if (!moov || !seen.has('ftyp') || !seen.has('mdat')) unsupported()
  return moov
}

async function readMovieBox(file: FileHandle, size: number): Promise<Buffer> {
  let at = 0, count = 0
  const seen = new Set<string>()
  let moov: Buffer | undefined
  while (at < size) {
    if (++count > MAX_BOXES) unsupported()
    const box = await readTopLevelBox(file, { offset: at, remaining: size - at })
    switch (box.type) {
      case 'ftyp':
        if (seen.has('ftyp') || box.end - at > MAX_FTYP_BYTES) unsupported()
        await checkBrand(file, box)
        break
      case 'mdat':
        break
      case 'moov':
        if (moov || box.end - box.data > MAX_MOOV_BYTES) unsupported()
        moov = await readPayload(file, box)
        break
      default: await checkTopLevelPadding(file, box)
    }
    seen.add(box.type)
    at = box.end
  }
  return requiredMovie(moov, seen)
}

export async function inspectVideoContainer(path: string, size: number): Promise<{ tags: Record<string, string>; tracks: number } | SkipDetail> {
  const file = await open(path, 'r')
  try {
    return inspectMoov(await readMovieBox(file, size))
  } catch (error) {
    if (error instanceof UnsupportedContainer) return error.detail
    throw error
  } finally { await file.close() }
}
