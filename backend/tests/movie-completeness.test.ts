import { decodeClock, verifyVariableClock } from '../src/modules/compression/movie-clock.js'
import { describe, expect, test } from 'bun:test'
import { assertCompleteMovie } from '../src/modules/compression/movie-completeness.js'

const u32 = (...values: number[]) => {
  const result = Buffer.alloc(values.length * 4)
  values.forEach((value, index) => result.writeUInt32BE(value, index * 4))
  return result
}
const box = (type: string, ...payload: Buffer[]) => {
  const body = Buffer.concat(payload)
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body])
}
const fullTable = (type: string, ...values: number[]) => box(type, u32(0, ...values))

function movie(options: { offset?: number; sizes?: number[]; timing?: number; reference?: number; extra?: Buffer; co64?: boolean } = {}) {
  const sizes = options.sizes ?? [3, 4]
  const sampleEntry = Buffer.alloc(8)
  sampleEntry.writeUInt16BE(options.reference ?? 1, 6)
  const mdhd = Buffer.alloc(24)
  mdhd.writeUInt32BE(1000, 12)
  mdhd.writeUInt32BE(2000, 16)
  const offset = options.offset ?? 100
  const offsets = options.co64 ? box('co64', u32(0, 1, 0, offset)) : fullTable('stco', 1, offset)
  return Buffer.concat([
    box('mvhd', mdhd),
    box('trak', box('tkhd', u32(0,0,0,1,0,2000)), box('mdia', box('mdhd', mdhd), box('hdlr', u32(0, 0), Buffer.from('vide')), box('minf', box('vmhd'),
      box('dinf', box('dref', u32(0, 1), box('url ', u32(1)))),
      box('stbl', box('stsd', u32(0, 1), box('avc1', sampleEntry)),
        fullTable('stts', 1, options.timing ?? 2, 1000), fullTable('stsc', 1, 1, 2, 1),
        fullTable('stsz', 0, 2, ...sizes), offsets, ...(options.extra ? [options.extra] : [])))))
  ])
}

describe('movie completeness', () => {
  test('accepts complete narrow and wide chunk offsets', () => {
    for (const co64 of [false, true]) expect(() => assertCompleteMovie(movie({ co64 }), { start: 100n, end: 107n })).not.toThrow()
  })
  test('a coarse movie clock cannot hide the last video sample behind an edit', () => {
    const base = movie()
    const track = base.indexOf('trak') - 4
    const media = base.indexOf('mdia') - 4
    const edit = box('edts', fullTable('elst', 1, 1, 0, 0x10000))
    const shortened = Buffer.concat([base.subarray(0, media), edit, base.subarray(media)])
    shortened.writeUInt32BE(base.readUInt32BE(track) + edit.length, track)
    shortened.writeUInt32BE(1, shortened.indexOf('mvhd') + 16)
    shortened.writeUInt32BE(1, shortened.indexOf('mvhd') + 20)
    shortened.writeUInt32BE(1, shortened.indexOf('tkhd') + 24)
    expect(() => assertCompleteMovie(shortened, { start: 100n, end: 107n })).toThrow()
    for (const [tag, offset] of [['mvhd', 20], ['tkhd', 24], ['elst', 12]] as const) {
      shortened.writeUInt32BE(2, shortened.indexOf(tag) + offset)
    }
    expect(() => assertCompleteMovie(shortened, { start: 100n, end: 107n })).not.toThrow()
  })
  test('rejects incomplete extents, tables, timing and external references', () => {
    for (const data of [movie({ offset: 101 }), movie({ sizes: [3] }), movie({ timing: 1 }), movie({ reference: 2 }),
      movie({ extra: fullTable('ctts', 1, 1, 0) }), movie({ extra: box('senc') })]) {
      expect(() => assertCompleteMovie(data, { start: 100n, end: 107n })).toThrow()
    }
  })
  test('rejects truncated inner boxes and invalid media bounds', () => {
    const data = movie()
    expect(() => assertCompleteMovie(data.subarray(0, data.length - 1), { start: 100n, end: 107n })).toThrow()
    expect(() => assertCompleteMovie(data, { start: 107n, end: 100n })).toThrow()
    expect(() => assertCompleteMovie(data, { start: 99n, end: 107n })).toThrow()
    expect(() => assertCompleteMovie(data, { start: 100n, end: 108n })).toThrow()
    const nonVideo = Buffer.from(data)
    nonVideo.write('soun', nonVideo.indexOf('hdlr') + 12, 'latin1')
    expect(() => assertCompleteMovie(nonVideo, { start: 100n, end: 107n })).toThrow()
  })
})

test('a wrapped nanosecond clock must agree with every sample and the narrow headers', () => {
  const base = movie()
  const track = base.indexOf('trak') - 4
  const media = base.indexOf('mdia') - 4
  const ticks = 6_000_000_000
  const wrapped = ticks % 2 ** 32
  const ms = Math.floor(wrapped / 1_000_000)
  const edit = box('edts', fullTable('elst', 1, ms, 0, 0x10000))
  const data = Buffer.concat([base.subarray(0, media), edit, base.subarray(media)])
  data.writeUInt32BE(base.readUInt32BE(track) + edit.length, track)
  data.writeUInt32BE(ms + 1, data.indexOf('mvhd') + 20)
  data.writeUInt32BE(ms, data.indexOf('tkhd') + 24)
  data.writeUInt32BE(1_000_000_000, data.indexOf('mdhd') + 16)
  data.writeUInt32BE(wrapped, data.indexOf('mdhd') + 20)
  data.writeUInt32BE(ticks / 2, data.indexOf('stts') + 16)
  const view = decodeClock(Buffer.from(data))
  expect(view.length).toBe(data.length + 12)
  expect(view.readBigUInt64BE(view.indexOf('mdhd') + 28)).toBe(BigInt(ticks))
  expect(() => assertCompleteMovie(view, { start: 100n, end: 107n })).not.toThrow()
  data.writeUInt32BE(wrapped + 1, data.indexOf('mdhd') + 20)
  expect(() => decodeClock(data)).toThrow()
})

test('variable-rate presentation permits a tick of jitter but rejects missing or duplicate timestamps', () => {
  const timing = { samples: 3, scale: 16_576n, start: 0n, stts: u32(0, 3, 1, 768, 1, 767, 1, 768) }
  const check = (shift: number) => verifyVariableClock({ ...timing, offsets: u32(0, 3, 1, 0, 1, shift, 1, 0) })
  expect(() => check(1)).not.toThrow()
  expect(() => check(767)).toThrow()
  expect(() => check(100)).toThrow()
})
