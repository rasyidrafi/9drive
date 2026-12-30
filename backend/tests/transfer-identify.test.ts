import { describe, expect, test } from 'bun:test'
import { Readable } from 'node:stream'
import { identifyMedia } from '../src/modules/verification/identify.js'

const signal = new AbortController().signal
function asset(bytes: Buffer) {
  return { size: BigInt(bytes.length), open: async (start: bigint, end: bigint) => Readable.from([bytes.subarray(Number(start), Number(end + 1n))]) }
}

describe('transfer media identification', () => {
  test.each([
    ['89504e470d0a1a0a', 'image', 'png'], ['ffd8ff', 'image', 'jpeg'],
    ['474946383961', 'image', 'gif'], ['49492a00', 'image', 'tiff'],
    ['524946460000000057454250', 'image', 'webp'], ['524946460000000041564920', 'probe', 'avi'],
    ['524946460000000057415645', 'not_media', 'wav'], ['000000186674797069736f6d', 'probe', 'bmff'],
    ['1a45dfa3', 'probe', 'ebml'], ['4f676753', 'probe', 'ogg'],
    ['255044462d', 'not_media', 'pdf'], ['504b0304', 'not_media', 'zip'],
    ['ffd8ff255044462d', 'not_media', 'polyglot'], ['0001', 'unknown', 'unknown'],
  ] satisfies [string, Awaited<ReturnType<typeof identifyMedia>>['kind'], string][])('%s identifies as %s/%s', async (hex, kind, format) => {
    expect(await identifyMedia(asset(Buffer.from(hex, 'hex')), signal)).toEqual({ kind, format })
  })

  test('reads only a bounded inclusive prefix', async () => {
    const bytes = Buffer.alloc(10000)
    const ranges: [bigint, bigint][] = []
    const source = { size: BigInt(bytes.length), open: async (start: bigint, end: bigint) => {
      ranges.push([start, end])
      return Readable.from([bytes.subarray(Number(start), Number(end + 1n))])
    } }
    await identifyMedia(source, signal)
    expect(ranges).toEqual([[0n, 4095n]])
  })

  test('rejects short and excessive provider responses', async () => {
    for (const data of [Buffer.alloc(2), Buffer.alloc(4)]) {
      await expect(identifyMedia({ size: 3n, open: async () => Readable.from([data]) }, signal)).rejects.toThrow()
    }
  })

  test('handles empty input and cancellation without opening', async () => {
    const controller = new AbortController()
    controller.abort()
    const source = { size: 0n, open: async () => { throw new Error('unexpected open') } }
    expect(await identifyMedia(source, signal)).toEqual({ kind: 'unknown', format: 'unknown' })
    await expect(identifyMedia(source, controller.signal)).rejects.toThrow()
  })
})
