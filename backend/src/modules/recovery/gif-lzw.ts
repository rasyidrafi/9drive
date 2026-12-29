const MAX_DICTIONARY_ENTRIES = 4096
const MAX_CODE_BITS = 12
const LENGTH_BYTES = 2
const BYTE_BITS = 8
const BYTE_SHIFT = 3
const BYTE_BIT_MASK = 7
const GIF_SCREEN_PACKED_OFFSET = 10
const SCREEN_BYTES = 13
const COLOR_TABLE_FLAG = 0x80
const COLOR_TABLE_SIZE_MASK = 7
const COLOR_ENTRY_BYTES = 3
const TRAILER = 0x3b
const EXTENSION = 0x21
const IMAGE_WIDTH_OFFSET = 4
const IMAGE_HEIGHT_OFFSET = 6
const IMAGE_PACKED_OFFSET = 8
const DESCRIPTOR_BYTES = 9
const MAX_SUB_BLOCKS = 65_536
const MAX_LZW_CODES = 4_000_000
const MAX_LZW_RESETS = 65_536

type WorkBudget = { subBlocks: number; codes: number; resets: number }
type CodeOptions = {
  data: Buffer
  minimum: number
  pixels: number
  colors: number
  budget: WorkBudget
}
type Decoder = {
  options: CodeOptions
  clear: number
  end: number
  width: number
  next: number
  bit: number
  previous: number
  count: number
  cleared: boolean
  lengths: DataView
  first: DataView
  largest: DataView
}
type GifCursor = { bytes: Buffer; position: number; globalColors: number; budget: WorkBudget }

function colorCount(packed: number): number {
  return packed & COLOR_TABLE_FLAG ? 1 << ((packed & COLOR_TABLE_SIZE_MASK) + 1) : 0
}

function reset(decoder: Decoder): void {
  decoder.width = decoder.options.minimum + 1
  decoder.next = decoder.end + 1
  decoder.previous = -1
}

function initializeLiterals(decoder: Decoder): void {
  const { lengths, first, largest, clear } = decoder
  for (let index = 0; index < clear; index++) {
    lengths.setUint16(index * LENGTH_BYTES, 1)
    first.setUint8(index, index)
    largest.setUint8(index, index)
  }
}

function decoderFor(options: CodeOptions): Decoder {
  const clear = 1 << options.minimum
  const decoder: Decoder = {
    options,
    clear,
    end: clear + 1,
    width: 0,
    next: 0,
    bit: 0,
    previous: -1,
    count: 0,
    cleared: false,
    lengths: new DataView(new ArrayBuffer(MAX_DICTIONARY_ENTRIES * LENGTH_BYTES)),
    first: new DataView(new ArrayBuffer(MAX_DICTIONARY_ENTRIES)),
    largest: new DataView(new ArrayBuffer(MAX_DICTIONARY_ENTRIES)),
  }
  initializeLiterals(decoder)
  reset(decoder)
  return decoder
}

function readCode(decoder: Decoder): number {
  let code = 0
  for (let index = 0; index < decoder.width; index++, decoder.bit++) {
    const octet = decoder.options.data.readUInt8(decoder.bit >> BYTE_SHIFT)
    code |= ((octet >> (decoder.bit & BYTE_BIT_MASK)) & 1) << index
  }
  return code
}

function appendEntry(decoder: Decoder, entryFirst: number): void {
  const { lengths, first, largest, previous, next } = decoder
  if (previous < 0 || next >= MAX_DICTIONARY_ENTRIES) return
  lengths.setUint16(next * LENGTH_BYTES, lengths.getUint16(previous * LENGTH_BYTES) + 1)
  first.setUint8(next, first.getUint8(previous))
  largest.setUint8(next, Math.max(largest.getUint8(previous), entryFirst))
  decoder.next++
  if (decoder.next === 1 << decoder.width && decoder.width < MAX_CODE_BITS) decoder.width++
}

function acceptCode(decoder: Decoder, code: number): boolean {
  const { next, previous, lengths, first, largest, options } = decoder
  const special = code === next && previous >= 0 && next < MAX_DICTIONARY_ENTRIES
  if (!special && (code >= next || lengths.getUint16(code * LENGTH_BYTES) === 0)) return false
  const entry = special ? previous : code
  const entryLength = lengths.getUint16(entry * LENGTH_BYTES) + Number(special)
  const entryFirst = first.getUint8(entry)
  const entryLargest = largest.getUint8(entry)
  if (entryLargest >= options.colors) return false
  decoder.count += entryLength
  if (decoder.count > options.pixels) return false
  appendEntry(decoder, entryFirst)
  decoder.previous = code
  return true
}

function validCodes(options: CodeOptions): boolean {
  const decoder = decoderFor(options)
  while (decoder.bit + decoder.width <= options.data.length * BYTE_BITS) {
    if (++options.budget.codes > MAX_LZW_CODES) throw new Error('DECODE_BUDGET_EXCEEDED')
    const code = readCode(decoder)
    if (code === decoder.clear) {
      if (++options.budget.resets > MAX_LZW_RESETS) throw new Error('DECODE_BUDGET_EXCEEDED')
      reset(decoder)
      decoder.cleared = true
      continue
    }
    if (!decoder.cleared) return false
    if (code === decoder.end) return decoder.count === options.pixels
    if (!acceptCode(decoder, code)) return false
  }
  return false
}

type BlockSpan = { start: number; end: number; length: number }

function scanSubBlocks(cursor: GifCursor): BlockSpan {
  const start = cursor.position
  let length = 0
  while (cursor.bytes.readUInt8(cursor.position) !== 0) {
    if (++cursor.budget.subBlocks > MAX_SUB_BLOCKS) throw new Error('DECODE_BUDGET_EXCEEDED')
    const size = cursor.bytes.readUInt8(cursor.position++)
    length += size
    cursor.position += size
  }
  const end = cursor.position++
  return { start, end, length }
}

function copySubBlocks(bytes: Buffer, span: BlockSpan): Buffer {
  const data = Buffer.allocUnsafe(span.length)
  let position = span.start
  let written = 0
  while (position < span.end) {
    const size = bytes.readUInt8(position++)
    bytes.copy(data, written, position, position + size)
    written += size
    position += size
  }
  return data
}

function validateImage(cursor: GifCursor): boolean {
  const { bytes, position } = cursor
  const width = bytes.readUInt16LE(position + IMAGE_WIDTH_OFFSET)
  const height = bytes.readUInt16LE(position + IMAGE_HEIGHT_OFFSET)
  const localColors = colorCount(bytes.readUInt8(position + IMAGE_PACKED_OFFSET))
  cursor.position += DESCRIPTOR_BYTES + localColors * COLOR_ENTRY_BYTES
  const minimum = bytes.readUInt8(cursor.position++)
  return validCodes({
    data: copySubBlocks(bytes, scanSubBlocks(cursor)),
    minimum,
    pixels: width * height,
    colors: localColors || cursor.globalColors,
    budget: cursor.budget,
  })
}

// WHY: parseGif must first validate all block boundaries and descriptors.
export function validateGifLzw(bytes: Buffer): boolean {
  const globalColors = colorCount(bytes.readUInt8(GIF_SCREEN_PACKED_OFFSET))
  const cursor: GifCursor = {
    bytes,
    globalColors,
    position: SCREEN_BYTES + globalColors * COLOR_ENTRY_BYTES,
    budget: { subBlocks: 0, codes: 0, resets: 0 },
  }
  while (cursor.position < bytes.length) {
    const kind = bytes.readUInt8(cursor.position++)
    if (kind === TRAILER) return true
    if (kind === EXTENSION) {
      cursor.position++
      scanSubBlocks(cursor)
      continue
    }
    if (!validateImage(cursor)) return false
  }
  return false
}
