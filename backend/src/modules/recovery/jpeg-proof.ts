import { Entropy, fail, makeTable, type Huffman } from './jpeg-proof-entropy.js'

export type JpegProof = { width: number; height: number }
type Component = { id: number; horizontal: number; vertical: number; quant: number; dc: number; ac: number; predictor: number }
type State = { width: number; height: number; restart: number; components: Component[]; quant: Set<number>; dc: Map<number, Huffman>; ac: Map<number, Huffman> }

const PREFIX = 0xff
const SOI = 0xd8
const EOI = 0xd9
const DQT = 0xdb
const DHT = 0xc4
const SOF = 0xc0
const DRI = 0xdd
const SOS = 0xda
const JFIF = 0xe0
const JFIF_HEADER_BYTES = 14
const JFIF_SIGNATURE = Buffer.from('JFIF\0', 'ascii')
const COMMENT = 0xfe
const RESTART_START = 0xd0
const RESTART_COUNT = 8
const BYTE_BITS = 8
const NIBBLE_BITS = 4
const LOW_NIBBLE = 15
const TABLE_ID_MAX = 3
const TABLE_INFO_MASK = 0xec
const AC_TABLE_FLAG = 0x10
const TABLE_LENGTHS = 16
const COEFFICIENTS = 64
const MAX_AC_INDEX = 63
const MAX_BYTES = 16777216
const MAX_PIXELS = 16_000_000
const MAX_BLOCKS = 2_000_000
const FRAME_HEADER_SIZE = 6
const FRAME_COMPONENT_SIZE = 3
const SCAN_HEADER_SIZE = 4
const FRAME_PRECISION = 8
const DC_MIN = -1024
const DC_MAX = 1023
const ZERO_RUN_LENGTH = 16

function word(data: Uint8Array, offset: number): number {
  return ((data.at(offset) ?? fail()) << BYTE_BITS) | (data.at(offset + 1) ?? fail())
}

function parseQuant(data: Uint8Array, state: State): void {
  for (let offset = 0; offset < data.length;) {
    const id = data[offset++] ?? fail()
    if (id > TABLE_ID_MAX || offset + COEFFICIENTS > data.length || state.quant.has(id)) fail()
    if (data.subarray(offset, offset + COEFFICIENTS).some(value => value === 0)) fail()
    state.quant.add(id)
    offset += COEFFICIENTS
  }
}

function parseHuffman(data: Uint8Array, state: State): void {
  for (let offset = 0; offset < data.length;) {
    const info = data[offset++] ?? fail()
    if ((info & TABLE_INFO_MASK) !== 0 || offset + TABLE_LENGTHS > data.length) fail()
    const counts = data.subarray(offset, offset + TABLE_LENGTHS)
    offset += TABLE_LENGTHS
    const count = counts.reduce((sum, value) => sum + value, 0)
    if (offset + count > data.length) fail()
    const isAc = !!(info & AC_TABLE_FLAG)
    const target = isAc ? state.ac : state.dc
    const id = info & TABLE_ID_MAX
    if (target.has(id)) fail()
    target.set(id, makeTable({ counts, symbols: data.subarray(offset, offset + count), ac: isAc }))
    offset += count
  }
}

function readComponent(data: Uint8Array, index: number): Component {
  const offset = FRAME_HEADER_SIZE + index * FRAME_COMPONENT_SIZE
  const sampling = data.at(offset + 1) ?? fail()
  return { id: data.at(offset) ?? fail(), horizontal: sampling >> NIBBLE_BITS, vertical: sampling & LOW_NIBBLE, quant: data.at(offset + 2) ?? fail(), dc: 0, ac: 0, predictor: 0 }
}

function validateLayout(components: Component[]): void {
  const first = components[0] ?? fail()
  if (![1, 2].includes(first.horizontal) || ![1, 2].includes(first.vertical)) fail()
  if (components.length === 1 && (first.horizontal !== 1 || first.vertical !== 1)) fail()
  if (components.slice(1).some(component => component.horizontal !== 1 || component.vertical !== 1)) fail()
  if (new Set(components.map(component => component.id)).size !== components.length) fail()
  if (components.some(component => component.quant > TABLE_ID_MAX)) fail()
}

function validateFrameHeader(data: Uint8Array, state: State): void {
  if (state.components.length || data.length < FRAME_HEADER_SIZE || data[0] !== FRAME_PRECISION) fail()
}

function parseFrame(data: Uint8Array, state: State): void {
  validateFrameHeader(data, state)
  const height = word(data, 1)
  const width = word(data, TABLE_ID_MAX)
  const count = data[FRAME_HEADER_SIZE - 1] ?? fail()
  if (!width || !height || width * height > MAX_PIXELS || (count !== 1 && count !== TABLE_ID_MAX)) fail()
  if (data.length !== FRAME_HEADER_SIZE + FRAME_COMPONENT_SIZE * count) fail()
  const components = Array.from({ length: count }, (_unused, index) => readComponent(data, index))
  validateLayout(components)
  state.width = width
  state.height = height
  state.components = components
}

function selectComponent({ data, state, index }: { data: Uint8Array; state: State; index: number }): void {
  const component = state.components.at(index) ?? fail()
  const selectors = data[2 + index * 2] ?? fail()
  const dc = selectors >> NIBBLE_BITS
  const ac = selectors & LOW_NIBBLE
  if (data[1 + index * 2] !== component.id || dc > TABLE_ID_MAX || ac > TABLE_ID_MAX) fail()
  if (!state.quant.has(component.quant) || !state.dc.has(dc) || !state.ac.has(ac)) fail()
  component.dc = dc
  component.ac = ac
}

function selectScan(data: Uint8Array, state: State): void {
  const count = state.components.length
  if (!count || data[0] !== count || data.length !== SCAN_HEADER_SIZE + count * 2) fail()
  if (data[data.length - FRAME_COMPONENT_SIZE] !== 0 || data[data.length - 2] !== MAX_AC_INDEX || data[data.length - 1] !== 0) fail()
  for (let index = 0; index < count; index++) selectComponent({ data, state, index })
}

function decodeAc(stream: Entropy, huffman: Huffman): void {
  let coefficient = 1
  while (coefficient < COEFFICIENTS) {
    const symbol = stream.symbol(huffman)
    if (symbol === 0) return
    const run = symbol >> NIBBLE_BITS
    const bits = symbol & LOW_NIBBLE
    if (!bits) {
      coefficient += ZERO_RUN_LENGTH
      if (coefficient > COEFFICIENTS) fail()
    } else {
      coefficient += run
      if (coefficient >= COEFFICIENTS) fail()
      stream.read(bits)
      coefficient++
    }
  }
}

function decodeBlock({ stream, component, state }: { stream: Entropy; component: Component; state: State }): void {
  const size = stream.symbol(state.dc.get(component.dc) ?? fail())
  const value = stream.read(size)
  component.predictor += size && value < 2 ** (size - 1) ? value - (2 ** size - 1) : value
  if (component.predictor < DC_MIN || component.predictor > DC_MAX) fail()
  decodeAc(stream, state.ac.get(component.ac) ?? fail())
}

function decodeMcu(stream: Entropy, state: State): void {
  for (const component of state.components) {
    for (let block = 0; block < component.horizontal * component.vertical; block++) decodeBlock({ stream, component, state })
  }
}

function countMcus(state: State): number {
  const first = state.components[0] ?? fail()
  const count = Math.ceil(state.width / (BYTE_BITS * first.horizontal)) * Math.ceil(state.height / (BYTE_BITS * first.vertical))
  const blocks = state.components.reduce((sum, component) => sum + component.horizontal * component.vertical, 0)
  if (count * blocks > MAX_BLOCKS) fail()
  return count
}

function restartScan({ stream, state, index }: { stream: Entropy; state: State; index: number }): void {
  stream.align()
  stream.marker(RESTART_START + ((index / state.restart - 1) % RESTART_COUNT))
  for (const component of state.components) component.predictor = 0
}

function decodeScan({ bytes, start, state }: { bytes: Uint8Array; start: number; state: State }): JpegProof {
  const stream = new Entropy(bytes, start)
  const count = countMcus(state)
  for (let index = 0; index < count; index++) {
    if (index && state.restart && index % state.restart === 0) restartScan({ stream, state, index })
    decodeMcu(stream, state)
  }
  stream.align()
  stream.marker(EOI)
  if (stream.pos !== bytes.length) fail()
  return { width: state.width, height: state.height }
}

function parseSegment({ marker, data, state }: { marker: number; data: Uint8Array; state: State }): void {
  if (marker === DQT) parseQuant(data, state)
  else if (marker === DHT) parseHuffman(data, state)
  else if (marker === SOF) parseFrame(data, state)
  else if (marker === DRI) {
    if (data.length !== 2) fail()
    state.restart = word(data, 0)
  } else if (marker === JFIF) {
    if (data.length !== JFIF_HEADER_BYTES || !JFIF_SIGNATURE.equals(data.subarray(0, JFIF_SIGNATURE.length))) fail()
  } else if (marker !== COMMENT) fail()
}

function validateStart(bytes: Uint8Array): void {
  if (bytes.length > MAX_BYTES || bytes[0] !== PREFIX || bytes[1] !== SOI) fail()
}

function prove(bytes: Uint8Array): JpegProof {
  validateStart(bytes)
  const state: State = { width: 0, height: 0, restart: 0, components: [], quant: new Set(), dc: new Map(), ac: new Map() }
  let pos = 2
  while (pos < bytes.length) {
    if (bytes[pos++] !== PREFIX) fail()
    while (bytes.at(pos) === PREFIX) pos++
    const marker = bytes[pos++] ?? fail()
    const length = word(bytes, pos)
    if (length < 2 || pos + length > bytes.length) fail()
    const data = bytes.subarray(pos + 2, pos + length)
    pos += length
    if (marker === SOS) {
      selectScan(data, state)
      return decodeScan({ bytes, start: pos, state })
    }
    parseSegment({ marker, data, state })
  }
  return fail()
}

export function proveBaselineJpeg(bytes: Uint8Array): JpegProof | null {
  try { return prove(bytes) } catch { return null }
}
