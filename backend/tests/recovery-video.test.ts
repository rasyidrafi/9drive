import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { renderPresentation } from '../src/modules/recovery/presentation.js'
import { planBmffRecovery } from '../src/modules/recovery/bmff-plan.js'
import { assertCompleteRecoveryMovie } from '../src/modules/recovery/video-completeness.js'
import { renderRecoveryVideo } from '../src/modules/recovery/render-video.js'

function asset(bytes: Buffer) {
  return { size: BigInt(bytes.length), mimeType: 'video/mp4', open: async (start: bigint, end: bigint) =>
    Readable.from([bytes.subarray(Number(start), Number(end + 1n))]) }
}

function overflowFixture() {
  const u32 = (...values: number[]) => {
    const data = Buffer.alloc(values.length * 4)
    values.forEach((value, index) => data.writeUInt32BE(value >>> 0, index * 4))
    return data
  }
  const box = (type: string, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts)
    return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body])
  }
  const table = (type: string, ...values: number[]) => box(type, u32(0, ...values))
  const total = 51_829_551_774n
  const step = Number(total / 932n)
  const remainder = Number(total % 932n)
  const ftyp = box('ftyp', Buffer.from('isom'), u32(0))
  const mdat = box('mdat', Buffer.alloc(932, 49))
  const mvhd = Buffer.alloc(100); mvhd.writeUInt32BE(1000, 12); mvhd.writeUInt32BE(290, 16)
  const tkhd = Buffer.alloc(84); tkhd.writeUInt32BE(3, 0); tkhd.writeUInt32BE(290, 20)
  const mdhd = Buffer.alloc(24); mdhd.writeUInt32BE(1_000_000_000, 12); mdhd.writeUInt32BE(Number(total % (1n << 32n)), 16)
  const entry = Buffer.alloc(78); entry.writeUInt16BE(1, 6)
  const stsd = box('stsd', u32(0, 1), box('avc1', entry, box('avcC')))
  const stbl = box('stbl', stsd, table('stts', 2, 932 - remainder, step, remainder, step + 1),
    box('ctts', u32(0x01000000, 3, 1, step, 1, -step, 930, 0)), table('stsc', 1, 1, 932, 1),
    table('stsz', 1, 932), table('stco', 1, ftyp.length + 8), table('stss', 1, 1))
  const dinf = box('dinf', box('dref', u32(0, 1), box('url ', u32(1))))
  const moov = box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd), box('edts', table('elst', 1, 290, 0, 0x10000)),
    box('mdia', box('mdhd', mdhd), box('hdlr', u32(0, 0), Buffer.from('vide')), box('minf', box('vmhd'), dinf, stbl))))
  moov.writeUInt32BE(2_458_974_315, 0)
  return Buffer.concat([ftyp, mdat, moov])
}

describe('recovery video profiles', () => {
  test('unsupported formats do not read or create output', async () => {
    const source = { size: 1n, mimeType: 'video/webm', open: async () => { throw new Error('unexpected read') } }
    expect(await renderRecoveryVideo(source, { format: 'webm', output: '/nonexistent/output', signal: new AbortController().signal })).toBeNull()
  })

  test('honors cancellation before attempting work', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(renderRecoveryVideo(asset(Buffer.from('x')), {
      format: 'mp4', output: '/nonexistent/output', signal: controller.signal,
    })).rejects.toThrow()
  })

  test('classifies a truncated ftyp box as unavailable', async () => {
    const bytes = Buffer.concat([Buffer.from([0, 0, 0, 32]), Buffer.from('ftypisom')])
    expect(await renderPresentation(asset(bytes), { output: '/nonexistent/output', signal: new AbortController().signal }))
      .toEqual({ kind: 'UNAVAILABLE', reason: 'INCOMPLETE_STRUCTURE' })
  })

  test('rejects a truncated synthetic movie before writing output', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'recovery-video-'))
    try {
      const input = join(dir, 'input.mp4')
      const output = join(dir, 'output.mp4')
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=5:duration=1',
        '-c:v', 'libx264', '-threads', '1', '-bf', '0', '-movflags', '+faststart', input])
      const bytes = await readFile(input)
      await expect(renderRecoveryVideo(asset(bytes.subarray(0, bytes.length - 1)), {
        format: 'mp4', output, signal: new AbortController().signal, expectedFrames: 5, expectedDurationMs: 1000,
      })).rejects.toThrow()
      await expect(stat(output)).rejects.toThrow()
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  test('verifies and preserves AVC with its AAC audio track', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'recovery-video-audio-'))
    try {
      const input = join(dir, 'input.mp4')
      const output = join(dir, 'output.mp4')
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=5:duration=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-c:v', 'libx264',
        '-threads', '1', '-bf', '0', '-c:a', 'aac', '-movflags', '+faststart', input])
      const bytes = await readFile(input)
      expect(await renderRecoveryVideo(asset(bytes), { format: 'mp4', output, signal: new AbortController().signal,
        })).toEqual({ mime: 'video/mp4' })
      expect(await readFile(output)).toEqual(bytes)
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  test('independently accepts the planner’s exact VFR/B-frame presentation proof', async () => {
    const plan = await planBmffRecovery(asset(overflowFixture()), new AbortController().signal)
    expect(plan).not.toBeNull()
    if (!plan) throw new Error('Missing recovery plan')
    const chunks: Buffer[] = []
    for await (const chunk of await plan.asset.open(0n, plan.asset.size - 1n)) chunks.push(chunk as Buffer)
    const result = Buffer.concat(chunks)
    const moov = result.indexOf('moov') - 4
    const mdat = result.indexOf('mdat') - 4
    const moovEnd = moov + result.readUInt32BE(moov)
    const mdatEnd = mdat + result.readUInt32BE(mdat)
    const timing = assertCompleteRecoveryMovie(result.subarray(moov + 8, moovEnd), { start: BigInt(mdat + 8), end: BigInt(mdatEnd) })
    expect(timing.intervals).toHaveLength(plan.frames)
    expect(timing.intervals.reduce((sum, frame) => sum + frame.duration, 0n)).toBe(51_829_551_774n)
    expect(plan.durationMs).toBe(51829.551774)
    const changed = Buffer.from(result.subarray(moov + 8, moovEnd))
    const ctts = changed.indexOf('ctts')
    changed.writeInt32BE(0, ctts + 16)
    expect(() => assertCompleteRecoveryMovie(changed, { start: BigInt(mdat + 8), end: BigInt(mdatEnd) })).toThrow()
  })

  test.each([0, 2])('checks bounded variable-timing AVC with %i B-frames', async bframes => {
    const dir = await mkdtemp(join(tmpdir(), 'recovery-video-vfr-'))
    try {
      const input = join(dir, 'input.mp4')
      const output = join(dir, 'output.mp4')
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=10:duration=1',
        '-vf', 'select=not(mod(n\\,3))', '-fps_mode', 'vfr', '-c:v', 'libx264', '-threads', '1', '-bf', String(bframes),
        '-movflags', '+faststart', input])
      const bytes = await readFile(input)
      const result = renderRecoveryVideo(asset(bytes), { format: 'mp4', output, signal: new AbortController().signal })
      if (bframes === 0) {
        expect(await result).toEqual({ mime: 'video/mp4' })
        expect(await readFile(output)).toEqual(bytes)
      } else {
        // This fixture's reordered sample durations do not form a proven partition.
        await expect(result).rejects.toThrow()
        await expect(stat(output)).rejects.toThrow()
      }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  test('rejects extra audio tracks, disabled tracks, and an intentional trim', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'recovery-video-edits-'))
    try {
      const input = join(dir, 'input.mp4')
      const multiple = join(dir, 'multiple.mp4')
      const trimmed = join(dir, 'trimmed.mp4')
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=5:duration=2',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2', '-c:v', 'libx264',
        '-threads', '1', '-g', '100', '-bf', '0', '-c:a', 'aac', '-movflags', '+faststart', input])
      execFileSync('ffmpeg', ['-v', 'error', '-i', input, '-map', '0:v:0', '-map', '0:a:0', '-map', '0:a:0',
        '-c', 'copy', '-movflags', '+faststart', multiple])
      execFileSync('ffmpeg', ['-v', 'error', '-ss', '0.4', '-i', input, '-t', '1', '-c', 'copy',
        '-movflags', '+faststart', trimmed])
      const disabled = await readFile(input)
      const tkhd = disabled.indexOf('tkhd')
      if (tkhd < 0) throw new Error('Missing tkhd')
      disabled.writeUInt32BE(0, tkhd + 4)
      for (const [name, bytes] of [['multiple', await readFile(multiple)], ['trimmed', await readFile(trimmed)], ['disabled', disabled]] as const) {
        const output = join(dir, `${name}-output.mp4`)
        await expect(renderRecoveryVideo(asset(bytes), { format: 'mp4', output, signal: new AbortController().signal })).rejects.toThrow()
        await expect(stat(output)).rejects.toThrow()
        if (name === 'trimmed') {
          expect(await renderPresentation(asset(bytes), { output, signal: new AbortController().signal }))
            .toEqual({ kind: 'UNAVAILABLE', reason: 'AMBIGUOUS_PRESENTATION' })
          await expect(stat(output)).rejects.toThrow()
        }
      }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  test('strictly verifies and copies a synthetic fast-start AVC presentation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'recovery-video-'))
    try {
      const input = join(dir, 'input.mp4')
      const output = join(dir, 'output.mp4')
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=5:duration=1',
        '-c:v', 'libx264', '-threads', '1', '-bf', '0', '-movflags', '+faststart', input])
      const bytes = await readFile(input)
      const options = { format: 'mp4', output, signal: new AbortController().signal, expectedFrames: 5, expectedDurationMs: 1000 }
      expect(await renderRecoveryVideo(asset(bytes), options)).toEqual({ mime: 'video/mp4' })
      expect(await readFile(output)).toEqual(bytes)
      expect(await renderRecoveryVideo(asset(bytes), { ...options, output: join(dir, 'fractional.mp4'), expectedDurationMs: 1000.0001 })).toEqual({ mime: 'video/mp4' })
      await expect(renderRecoveryVideo(asset(bytes), { ...options, output: join(dir, 'wrong.mp4'), expectedFrames: 4 })).rejects.toThrow()
      await expect(stat(join(dir, 'wrong.mp4'))).rejects.toThrow()
      await expect(renderRecoveryVideo(asset(bytes), { ...options, output: join(dir, 'wrong-time.mp4'), expectedDurationMs: 900 })).rejects.toThrow()
      let passes = 0
      const changing = { ...asset(bytes), open: async (start: bigint, end: bigint) => {
        const fullPass = start === 0n && end === BigInt(bytes.length - 1)
        if (fullPass) passes++
        const data = Buffer.from(bytes)
        if (fullPass && passes === 3) data[data.length - 1] ^= 1
        return Readable.from([data.subarray(Number(start), Number(end + 1n))])
      } }
      const changedOutput = join(dir, 'changed.mp4')
      await expect(renderRecoveryVideo(changing, { ...options, output: changedOutput })).rejects.toThrow()
      await expect(stat(changedOutput)).rejects.toThrow()
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
})


function wrapEncodedMovie(original: Buffer): Buffer {
  const movie = Buffer.from(original)
  const stts = movie.indexOf('stts') + 4
  expect(movie.readUInt32BE(stts + 4)).toBe(1)
  expect(movie.readUInt32BE(stts + 8)).toBe(932)
  const total = 51_829_551_774n
  const step = Number(total / 932n)
  const remainder = Number(total % 932n)
  const extra = Buffer.alloc(8)
  extra.writeUInt32BE(remainder, 0)
  extra.writeUInt32BE(step + 1, 4)
  movie.writeUInt32BE(2, stts + 4)
  movie.writeUInt32BE(932 - remainder, stts + 8)
  movie.writeUInt32BE(step, stts + 12)
  const mdhd = movie.indexOf('mdhd') + 4
  expect(movie.readUInt32BE(mdhd)).toBe(0)
  movie.writeUInt32BE(1_000_000_000, mdhd + 12)
  movie.writeUInt32BE(Number(total % (1n << 32n)), mdhd + 16)
  for (const [box, duration] of [['mvhd', 16], ['tkhd', 20], ['elst', 8]] as const) {
    const pos = movie.indexOf(box) + 4
    movie.writeUInt32BE(290, pos + duration)
  }
  for (const box of ['trak', 'mdia', 'minf', 'stbl', 'stts']) {
    const pos = movie.indexOf(box) - 4
    movie.writeUInt32BE(movie.readUInt32BE(pos) + extra.length, pos)
  }
  movie.writeUInt32BE(2_458_974_315, movie.indexOf('moov') - 4)
  return Buffer.concat([movie.subarray(0, stts + 16), extra, movie.subarray(stts + 16)])
}

test('recovers a sandbox-decoded level 5.1 AVC movie with the exact 932-sample 12-wrap timing and truncated outer header', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-avc-wrap-'))
  try {
    const original = join(dir, 'source.mp4')
    const output = join(dir, 'presentation.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=18', '-frames:v', '932',
      '-c:v', 'libx264', '-threads', '1', '-bf', '0', '-level:v', '5.1', '-pix_fmt', 'yuv420p', '-video_track_timescale', '18000', original])
    const wrapped = wrapEncodedMovie(await readFile(original))
    const source = { ...asset(wrapped), mimeType: 'application/octet-stream' }
    const signal = AbortSignal.timeout(15_000)
    const plan = await planBmffRecovery(source, signal)
    expect(plan?.durationMs).toBe(51829.551774)
    expect(await renderPresentation(source, { output, signal })).toEqual({ kind: 'REPAIRED', mime: 'video/mp4' })
    const repaired = await readFile(output)
    expect(repaired.indexOf('moov')).toBeLessThan(repaired.indexOf('mdat'))
    const sourceMdat = wrapped.indexOf('mdat')
    const payloadLength = wrapped.readUInt32BE(sourceMdat - 4) - 8
    const outMdat = repaired.indexOf('mdat')
    expect(repaired.subarray(outMdat + 4, outMdat + 4 + payloadLength).equals(wrapped.subarray(sourceMdat + 4, sourceMdat + 4 + payloadLength))).toBe(true)
  } finally { await rm(dir, { recursive: true, force: true }) }
}, 20_000)

test('repairs a final oversized moov with rounded clocks and complete unwrapped AVC samples', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-rounded-'))
  try {
    const source = join(dir, 'source.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=30000/1001',
      '-frames:v', '44', '-c:v', 'libx264', '-threads', '1', '-bf', '2', '-level:v', '6.2', '-video_track_timescale', '30000', '-movie_timescale', '1000', source])
    const movie = await readFile(source)
    const moov = movie.lastIndexOf('moov') - 4
    movie.writeUInt32BE(2_458_974_315, moov)
    movie.writeUInt32BE(15, movie.indexOf('tkhd', moov) + 4)
    movie.writeUInt32BE(1469, movie.indexOf('mvhd', moov) + 20)
    movie.writeUInt32BE(1468, movie.indexOf('tkhd', moov) + 24)
    movie.writeUInt32BE(1468, movie.indexOf('elst', moov) + 12)
    const signal = AbortSignal.timeout(15_000)
    const plan = await planBmffRecovery(asset(movie), signal)
    expect(plan?.frames).toBe(44)
    expect(plan?.asset.size).toBe(BigInt(movie.length))
    const output = join(dir, 'output')
    expect(await renderPresentation(asset(movie), { signal, output })).toEqual({ kind: 'REPAIRED', mime: 'video/mp4' })
    const repaired = await readFile(output)
    expect(repaired.subarray(repaired.indexOf('mdat') + 4)).toEqual(movie.subarray(movie.indexOf('mdat') + 4, moov))
    const reordered = Buffer.from(movie)
    const secondRunOffset = reordered.indexOf('ctts', moov) + 24
    reordered.writeUInt32BE(reordered.readUInt32BE(secondRunOffset) + 1, secondRunOffset)
    const delayed = join(dir, 'rounded')
    expect(await renderPresentation(asset(reordered), { signal, output: delayed })).toEqual({ kind: 'REPAIRED', mime: 'video/mp4' })
    const verified = await readFile(delayed)
    expect(verified.readUInt32BE(verified.indexOf('ctts') + 24)).toBe(reordered.readUInt32BE(secondRunOffset))
    const ordinary = renderRecoveryVideo(asset(verified), { format: 'mp4', signal, output: join(dir, 'ordinary') })
    await expect(ordinary).rejects.toThrow()
    reordered.writeUInt32BE(movie.readUInt32BE(secondRunOffset) + 10, secondRunOffset)
    expect(await planBmffRecovery(asset(reordered), signal)).toBeNull()
    const trim = Buffer.from(movie)
    trim.writeUInt32BE(1000, trim.indexOf('elst', moov) + 12)
    expect(await planBmffRecovery(asset(trim), signal)).toBeNull()
    const changed = Buffer.from(movie)
    changed.writeUInt32BE(44, changed.indexOf('elst', moov) + 16)
    expect(await planBmffRecovery(asset(changed), signal)).toBeNull()
  } finally { await rm(dir, { recursive: true, force: true }) }
}, 20_000)
