export type Huffman = Map<number, number>

const MAX_CODE_LENGTH = 16
const BYTE_BITS = 8
const MARKER_PREFIX = 0xff
const LOW_NIBBLE = 15
const MAX_AC_SIZE = 10
const MAX_DC_SIZE = 11
const ZERO_RUN = 0xf0

export const fail = (): never => { throw new Error('Invalid or unsupported JPEG') }

type TableOptions = { counts: Uint8Array; symbols: Uint8Array; ac: boolean }

function validSymbol(symbol: number, ac: boolean): boolean {
  if (!ac) return symbol <= MAX_DC_SIZE
  const size = symbol & LOW_NIBBLE
  return size <= MAX_AC_SIZE && (size !== 0 || symbol === 0 || symbol === ZERO_RUN)
}

export function makeTable({ counts, symbols, ac }: TableOptions): Huffman {
  const result: Huffman = new Map()
  const seen = new Set<number>()
  let code = 0
  let index = 0
  for (let length = 1; length <= MAX_CODE_LENGTH; length++) {
    const count = counts[length - 1] ?? fail()
    // WHY: all-ones codes would make entropy padding ambiguous.
    if (code + count >= 2 ** length) fail()
    for (let entry = 0; entry < count; entry++) {
      const symbol = symbols[index++] ?? fail()
      if (seen.has(symbol) || !validSymbol(symbol, ac)) fail()
      seen.add(symbol)
      result.set((1 << length) + code++, symbol)
    }
    code *= 2
  }
  if (index === 0 || index !== symbols.length) fail()
  return result
}

export class Entropy {
  pos: number
  private bits = 0
  private value = 0
  constructor(private readonly bytes: Uint8Array, start: number) { this.pos = start }
  bit(): number {
    if (!this.bits) {
      this.value = this.bytes[this.pos++] ?? fail()
      if (this.value === MARKER_PREFIX && this.bytes[this.pos++] !== 0) fail()
      this.bits = BYTE_BITS
    }
    return (this.value >> --this.bits) & 1
  }
  read(count: number): number {
    let value = 0
    for (let index = 0; index < count; index++) value = value * 2 + this.bit()
    return value
  }
  symbol(huffman: Huffman): number {
    let code = 1
    for (let length = 1; length <= MAX_CODE_LENGTH; length++) {
      code = code * 2 + this.bit()
      const symbol = huffman.get(code)
      if (symbol !== undefined) return symbol
    }
    return fail()
  }
  align(): void {
    if (this.bits && (this.value & ((1 << this.bits) - 1)) !== (1 << this.bits) - 1) fail()
    this.bits = 0
  }
  marker(expected: number): void {
    if (this.bytes[this.pos++] !== MARKER_PREFIX) fail()
    while (this.bytes[this.pos] === MARKER_PREFIX) this.pos++
    if (this.bytes[this.pos++] !== expected) fail()
  }
}
