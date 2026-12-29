import { describe, expect, test } from 'bun:test'
import { Readable } from 'node:stream'
import { presentationJitter } from '../src/modules/recovery/presentation-timing.js'
import { planBmffRecovery } from '../src/modules/recovery/bmff-plan.js'
import type { Asset } from '../src/modules/compression/validate.js'

const u32 = (...values: number[]) => {
  const b = Buffer.alloc(values.length * 4)
  values.forEach((value, index) => b.writeUInt32BE(value >>> 0, index * 4))
  return b
}
const box = (type: string, ...payload: Buffer[]) => {
  const body = Buffer.concat(payload)
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body])
}
const table = (type: string, ...values: number[]) => box(type, u32(0, ...values))
const fullDuration = 51_829_551_774n
const step = Number(fullDuration / 932n)
const extra = Number(fullDuration % 932n)

function fixture(front = false, wideChunks = false, padding = 0, malformed = true) {
  const ftyp = box('ftyp', Buffer.from('isom'), u32(0))
  const mdat = box('mdat', Buffer.from(Array.from({ length: 932 }, (_, index) => index % 251)))
  function moov(offset: number) {
    const mvhd = Buffer.alloc(100)
    mvhd.writeUInt32BE(1000, 12)
    mvhd.writeUInt32BE(290, 16)
    const tkhd = Buffer.alloc(84)
    tkhd.writeUInt32BE(3, 0)
    tkhd.writeUInt32BE(290, 20)
    const mdhd = Buffer.alloc(24)
    mdhd.writeUInt32BE(1_000_000_000, 12)
    mdhd.writeUInt32BE(Number(fullDuration % (1n << 32n)), 16)
    const entry = Buffer.alloc(78)
    entry.writeUInt16BE(1, 6)
    const stsd = box('stsd', u32(0, 1), box('avc1', entry, box('avcC', Buffer.alloc(padding))))
    const stts = table('stts', 2, 932 - extra, step, extra, step + 1)
    const ctts = box('ctts', u32(0x01000000, 3, 1, step, 1, -step, 930, 0))
    const chunks = wideChunks ? box('co64', u32(0, 2, 0, offset, 0, offset + 466)) : table('stco', 1, offset)
    const mapping = wideChunks ? table('stsc', 1, 1, 466, 1) : table('stsc', 1, 1, 932, 1)
    const sizes = wideChunks ? table('stsz', 0, 932, ...Array<number>(932).fill(1)) : table('stsz', 1, 932)
    const stbl = box('stbl', stsd, stts, ctts, mapping, sizes, chunks, table('stss', 1, 1))
    const dinf = box('dinf', box('dref', u32(0, 1), box('url ', u32(1))))
    return box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd), box('edts', table('elst', 1, 290, 0, 0x10000)),
      box('mdia', box('mdhd', mdhd), box('hdlr', u32(0, 0), Buffer.from('vide')), box('minf', box('vmhd'), dinf, stbl))))
  }
  const first = moov(0)
  const offset = ftyp.length + (front ? first.length : 0) + 8
  const header = moov(offset)
  const result = Buffer.concat(front ? [ftyp, header, mdat] : [ftyp, mdat, header])
  if (malformed) result.writeUInt32BE(2_458_974_315, result.indexOf('moov') - 4)
  return result
}
function asset(data: Buffer): Asset {
  return { size: BigInt(data.length), mimeType: 'video/mp4', async open(start, end) {
    return Readable.from([data.subarray(Number(start), Number(end + 1n))])
  } }
}
async function read(a: Asset, start = 0n, end = a.size - 1n) {
  const chunks: Buffer[] = []
  for await (const chunk of await a.open(start, end)) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}
const signal = () => new AbortController().signal

describe('BMFF overflow recovery planner', () => {
  test('repairs a 12-wrap VFR movie with oversized final moov and exact ranged output', async () => {
    const original = fixture()
    const plan = await planBmffRecovery(asset(original), signal())
    expect(plan).not.toBeNull()
    if (!plan) throw new Error('missing plan')
    expect(plan.frames).toBe(932)
    expect(plan.durationMs).toBe(51829.551774)
    expect(plan.asset.size).toBe(BigInt(original.length + 12))
    const output = await read(plan.asset)
    expect(await read(plan.asset)).toEqual(output)
    const moovStart = BigInt(output.indexOf('moov') - 4)
    for await (const chunk of await plan.asset.open(moovStart, moovStart + 7n)) (chunk as Buffer).fill(0)
    expect(await read(plan.asset)).toEqual(output)
    for (const [start, end] of [[0, 7], [10, 40], [original.indexOf('moov') - 4, original.indexOf('moov') + 60], [output.length - 30, output.length - 1]]) {
      expect(await read(plan.asset, BigInt(start), BigInt(end))).toEqual(output.subarray(start, end + 1))
    }
    const mdhd = output.indexOf('mdhd') + 4
    expect(output.readUInt32BE(mdhd)).toBe(0x01000000)
    expect(output.readBigUInt64BE(mdhd + 24)).toBe(fullDuration)
    const oldOffset = original.readUInt32BE(original.indexOf('stco') + 12)
    const newOffset = output.readUInt32BE(output.indexOf('stco') + 12)
    const oldMoov = original.indexOf('moov') - 4
    expect(newOffset).toBe(oldOffset + original.length - oldMoov + 12)
    expect(output.indexOf('moov')).toBeLessThan(output.indexOf('mdat'))
    expect(output.subarray(newOffset, newOffset + 932)).toEqual(original.subarray(oldOffset, oldOffset + 932))
    expect(output.readUInt32BE(output.indexOf('mvhd') + 20)).toBe(51830)
    expect(output.readUInt32BE(output.indexOf('elst') + 12)).toBe(51830)
  })
  test('does not expand edits in an intact container, whether moov is first or last', async () => {
    for (const front of [false, true]) {
      const original = fixture(front, false, 0, false)
      const copy = Buffer.from(original)
      expect(await planBmffRecovery(asset(original), signal())).toBeNull()
      expect(original).toEqual(copy)
    }
  })
  test('repairs an oversized final moov only after EOF and sample-partition proof', async () => {
    const initial = fixture()
    const initialMoovSize = initial.length - (initial.indexOf('moov') - 4)
    const original = fixture(false, false, 14_076 - initialMoovSize)
    const oldMoov = original.indexOf('moov') - 4
    expect(original.length - oldMoov).toBe(14_076)
    original.writeUInt32BE(2_458_974_315, oldMoov)
    const plan = await planBmffRecovery(asset(original), signal())
    expect(plan).not.toBeNull()
    if (!plan) throw new Error('missing plan')
    const output = await read(plan.asset)
    const newMoov = output.indexOf('moov') - 4
    const oldOffset = original.readUInt32BE(original.indexOf('stco') + 12)
    const newOffset = output.readUInt32BE(output.indexOf('stco') + 12)
    expect(newMoov).toBe(16)
    expect(output.readUInt32BE(newMoov)).toBe(original.length - oldMoov + 12)
    expect(newOffset).toBe(oldOffset + original.length - oldMoov + 12)
    expect(output.subarray(newOffset, newOffset + 932)).toEqual(original.subarray(oldOffset, oldOffset + 932))
    expect(await read(plan.asset, 10n, BigInt(newOffset + 20))).toEqual(output.subarray(10, newOffset + 21))
    expect(await read(plan.asset)).toEqual(output)

    const short = original.subarray(0, original.length - 1)
    expect(await planBmffRecovery(asset(short), signal())).toBeNull()
    const trailing = Buffer.concat([original, box('free')])
    expect(await planBmffRecovery(asset(trailing), signal())).toBeNull()
    const brokenExtent = Buffer.from(original)
    brokenExtent.writeUInt32BE(oldOffset + 1, brokenExtent.indexOf('stco') + 12)
    expect(await planBmffRecovery(asset(brokenExtent), signal())).toBeNull()
    const premature = fixture(true)
    premature.writeUInt32BE(2_458_974_315, premature.indexOf('moov') - 4)
    expect(await planBmffRecovery(asset(premature), signal())).toBeNull()
  })
  test('relocates wide offsets in an oversized final moov', async () => {
    const original = fixture(false, true)
    original.writeUInt32BE(2_458_974_315, original.indexOf('moov') - 4)
    const plan = await planBmffRecovery(asset(original), signal())
    expect(plan).not.toBeNull()
    if (!plan) throw new Error('missing plan')
    const output = await read(plan.asset)
    const oldOffset = original.readBigUInt64BE(original.indexOf('co64') + 12)
    const newOffset = output.readBigUInt64BE(output.indexOf('co64') + 12)
    const offsetDelta = BigInt(original.length - (original.indexOf('moov') - 4) + 12)
    expect(newOffset).toBe(oldOffset + offsetDelta)
    expect(output.readBigUInt64BE(output.indexOf('co64') + 20)).toBe(newOffset + 466n)
    expect(output.subarray(Number(newOffset), Number(newOffset) + 932)).toEqual(original.subarray(Number(oldOffset), Number(oldOffset) + 932))
  })
  test('rejects ambiguous timing, bad partitions, non-video and incompatible headers', async () => {
    const mutations: ((data: Buffer) => void)[] = [
      b => b.writeUInt32BE(289944221, b.indexOf('mdhd') + 20),
      b => b.writeUInt32BE(291, b.indexOf('mvhd') + 20),
      b => b.writeUInt32BE(289, b.indexOf('mvhd') + 20),
      b => b.writeUInt32BE(289, b.indexOf('tkhd') + 24),
      b => b.writeUInt32BE(289, b.indexOf('elst') + 12),
      b => b.writeUInt32BE(2, b.indexOf('elst') + 8),
      b => b.writeInt32BE(-1, b.indexOf('elst') + 16),
      b => b.writeUInt32BE(1, b.indexOf('elst') + 16),
      b => b.writeUInt32BE(1, b.indexOf('ctts') + 16),
      b => b.writeUInt32BE(b.readUInt32BE(b.indexOf('stco') + 12) + 1, b.indexOf('stco') + 12),
      b => b.writeUInt32BE(931, b.indexOf('stsz') + 12),
      b => b.write('soun', b.indexOf('hdlr') + 12),
      b => b.writeUInt32BE(0, b.indexOf('tkhd') + 4),
      b => b.write('hvc1', b.indexOf('avc1')),
      b => b.writeUInt32BE(2, b.indexOf('url ') + 4),
    ]
    for (const mutate of mutations) {
      const data = fixture()
      mutate(data)
      expect(await planBmffRecovery(asset(data), signal())).toBeNull()
    }
  })
  test('rejects multiple edit containers or edit lists even when all entries agree', async () => {
    for (const type of ['edts', 'elst']) {
      const original = fixture()
      const start = original.indexOf(type) - 4
      const length = original.readUInt32BE(start)
      const end = start + length
      const duplicate = Buffer.concat([original.subarray(0, end), original.subarray(start, end), original.subarray(end)])
      for (const parent of type === 'edts' ? ['trak'] : ['trak', 'edts']) {
        const pos = original.indexOf(parent) - 4
        duplicate.writeUInt32BE(original.readUInt32BE(pos) + length, pos)
      }
      expect(await planBmffRecovery(asset(duplicate), signal())).toBeNull()
    }
  })
  test('supports wide chunk offsets, variable sizes and an edit starting at earliest PTS', async () => {
    const data = fixture(false, true)
    const ctts = data.indexOf('ctts')
    data.writeUInt32BE(step * 2, ctts + 16)
    data.writeInt32BE(0, ctts + 24)
    data.writeInt32BE(step, ctts + 32)
    data.writeInt32BE(step, data.indexOf('elst') + 16)
    data.writeUInt32BE(289, data.indexOf('mvhd') + 20)
    data.writeUInt32BE(289, data.indexOf('tkhd') + 24)
    data.writeUInt32BE(289, data.indexOf('elst') + 12)
    const plan = await planBmffRecovery(asset(data), signal())
    expect(plan).not.toBeNull()
    if (!plan) throw new Error('missing plan')
    const output = await read(plan.asset)
    const pos = output.indexOf('co64')
    const old = data.indexOf('co64')
    const shift = BigInt(data.length - (data.indexOf('moov') - 4) + 12)
    expect(output.readBigUInt64BE(pos + 12)).toBe(data.readBigUInt64BE(old + 12) + shift)
    expect(output.readBigUInt64BE(pos + 20)).toBe(data.readBigUInt64BE(old + 20) + shift)
    expect(output.readInt32BE(output.indexOf('elst') + 16)).toBe(step)
  })
  test('accepts another exact twelve-wrap duration with a matching short header', async () => {
    const data = fixture()
    const changed = fullDuration - 932n
    data.writeUInt32BE(Number(changed % (1n << 32n)), data.indexOf('mdhd') + 20)
    const stts = data.indexOf('stts')
    data.writeUInt32BE(step - 1, stts + 16)
    data.writeUInt32BE(step, stts + 24)
    const ctts = data.indexOf('ctts')
    data.writeUInt32BE(step - 1, ctts + 16)
    data.writeInt32BE(-(step - 1), ctts + 24)
    const plan = await planBmffRecovery(asset(data), signal())
    expect(plan?.durationMs).toBe(Number(changed) / 1_000_000)
  })
  test('proves another wrapped nanosecond clock with reordered, rounded display times', async () => {
    const base = fixture()
    const moov = base.lastIndexOf('moov') - 4
    const data = Buffer.concat([base.subarray(0, moov), Buffer.alloc(60), base.subarray(moov)])
    const count = 992
    const total = (12n << 32n) + 3_626_614_000n
    const delta = Number(total / BigInt(count))
    const residual = Number(total % BigInt(count))
    data.writeUInt32BE(count + 8, data.indexOf('mdat') - 4)
    data.writeUInt32BE(3627, data.indexOf('mvhd') + 20)
    data.writeUInt32BE(15, data.indexOf('tkhd') + 4)
    data.writeUInt32BE(3626, data.indexOf('tkhd') + 24)
    data.writeUInt32BE(3626, data.indexOf('elst') + 12)
    data.writeUInt32BE(Number(total % (1n << 32n)), data.indexOf('mdhd') + 20)
    u32(count - residual, delta, residual, delta + 1).copy(data, data.indexOf('stts') + 12)
    u32(1, delta + 55_611, 1, -delta, count - 2, 0).copy(data, data.indexOf('ctts') + 12)
    data.writeUInt32BE(count, data.indexOf('stsc') + 16)
    data.writeUInt32BE(count, data.indexOf('stsz') + 12)
    const plan = await planBmffRecovery(asset(data), signal())
    expect(plan?.frames).toBe(count)
    if (!plan) throw new Error('missing plan')
    const output = await read(plan.asset)
    expect(output.readBigUInt64BE(output.indexOf('mdhd') + 28)).toBe(total)
    expect(output.readUInt32BE(output.indexOf('ctts') + 16)).toBe(delta + 55_611)
    expect(output.readUInt32BE(output.indexOf('elst') + 12)).toBe(Number((total + 999_999n) / 1_000_000n))
    data.writeUInt32BE(3625, data.indexOf('elst') + 12)
    expect(await planBmffRecovery(asset(data), signal())).toBeNull()
  })
  test('permits exact VFR but rejects drift, duplicates, missing intervals and sub-frame cuts', () => {
    const timing = { scale: 1_000_000n, ticks: 200_000n }
    const cadence = (starts: number[]) => starts.map(start => ({ start: BigInt(start), duration: 40_000n }))
    expect(presentationJitter([{ start: 0n, duration: 1n }, { start: 1n, duration: 199_999n }], timing)).toBe(0n)
    expect(presentationJitter(cadence([0, 40_056, 80_000, 120_000, 160_000]), timing)).toBe(250n)
    for (const starts of [
      [0, 40_200, 80_400, 120_200, 160_000],
      [0, 40_000, 40_000, 120_000, 160_000],
      [0, 40_000, 120_000, 160_000],
      [0, 40_000, 80_000, 120_000, 160_251],
      [-1, 40_000, 80_000, 120_000, 160_000],
    ]) expect(presentationJitter(cadence(starts), timing)).toBeUndefined()
    const fast = [{ start: 0n, duration: 1000n }, { start: 1011n, duration: 1000n }]
    expect(presentationJitter(fast, { scale: timing.scale, ticks: 2000n })).toBeUndefined()
  })
  test('rounds the restored movie duration up so the final frame is not trimmed', async () => {
    const data = fixture()
    const changed = fullDuration - 186_400n
    data.writeUInt32BE(Number(changed % (1n << 32n)), data.indexOf('mdhd') + 20)
    const stts = data.indexOf('stts')
    data.writeUInt32BE(step - 200, stts + 16)
    data.writeUInt32BE(step + 1 - 200, stts + 24)
    const ctts = data.indexOf('ctts')
    data.writeUInt32BE(step - 200, ctts + 16)
    data.writeInt32BE(-(step - 200), ctts + 24)
    const plan = await planBmffRecovery(asset(data), signal())
    expect(plan).not.toBeNull()
    if (!plan) throw new Error('missing plan')
    const output = await read(plan.asset)
    expect(output.readUInt32BE(output.indexOf('mvhd') + 20)).toBe(51830)
    expect(output.readUInt32BE(output.indexOf('elst') + 12)).toBe(51830)
  })
  test('does not hide provider failures as unsupported input', async () => {
    const a = asset(fixture())
    a.open = async () => { throw new Error('provider failed') }
    await expect(planBmffRecovery(a, signal())).rejects.toBeDefined()
  })
  test('propagates cancellation', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(planBmffRecovery(asset(fixture()), controller.signal)).rejects.toBeDefined()
  })
})
