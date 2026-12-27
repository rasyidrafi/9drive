import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm, readdir, stat, readFile, writeFile, appendFile, copyFile, truncate, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { compressVideo } from '../src/modules/compressor/video.js'
import { probeIssue } from '../src/modules/compressor/video-probe.js'
import { validate } from '../src/modules/compression/validate.js'

const exec = promisify(execFile)
const signal = () => new AbortController().signal
let available = false
let realFfmpeg = ''
test.before(async () => {
  try {
    await exec('ffmpeg', ['-version'])
    await exec('ffprobe', ['-version'])
    const encoders = await exec('ffmpeg', ['-hide_banner', '-encoders'])
    available = encoders.stdout.includes('libx264')
    realFfmpeg = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim()
  } catch { /* FFmpeg is an optional local dependency */ }
})

async function temporary<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'compressor-video-test-'))
  try { return await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}
async function ffmpeg(args: string[]): Promise<void> {
  await exec('ffmpeg', ['-nostdin', '-y', '-v', 'error', ...args], { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 })
}
async function makeVideo(path: string, options: { audio?: boolean; sei?: boolean; vfr?: boolean; tiny?: boolean } = {}): Promise<void> {
  const source = options.tiny ? 'color=c=black:size=160x120:rate=15:duration=1' : 'testsrc2=size=160x120:rate=15:duration=2'
  const inputs = ['-f', 'lavfi', '-i', source]
  if (options.audio) inputs.push('-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2')
  const maps = options.audio ? ['-map', '0:v', '-map', '1:a', '-map', '2:a'] : ['-map', '0:v']
  const varying = options.vfr ? ['-vf', 'select=not(mod(n\\,2))+not(mod(n\\,5))', '-fps_mode', 'vfr'] : []
  await ffmpeg([...inputs, ...maps, ...varying, '-c:v', 'libx264', '-threads:v', '1',
    '-preset', options.tiny ? 'veryslow' : 'ultrafast', '-crf', options.tiny ? '40' : '0',
    ...(options.sei ? [] : ['-bsf:v', 'filter_units=remove_types=6']),
    ...(options.audio ? ['-c:a', 'aac', '-threads:a', '1', '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=fra'] : []),
    '-metadata', 'title=Family clip', '-metadata', 'comment=Important note',
    '-metadata', 'creation_time=2024-02-01T00:00:00Z', '-movflags', '+faststart', path])
}
async function inspect(path: string): Promise<any> {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path])
  return JSON.parse(stdout)
}
async function packetReport(path: string): Promise<string> {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_packets', '-show_data_hash', 'sha256',
    '-show_entries', 'packet=stream_index,pts_time,dts_time,duration_time,data_hash', '-of', 'compact=p=1', path])
  return stdout
}
async function noPartials(dir: string): Promise<void> {
  assert.equal((await readdir(dir)).some(name => name.startsWith('.video-compress-')), false)
}



async function verifyVideo(input: string, output: string) {
    const asset = async (path: string) => ({
      size: BigInt((await stat(path)).size), mimeType: 'video/mp4',
      open: async (start: bigint, end: bigint) => createReadStream(path, { start: Number(start), end: Number(end) }),
    })
    const hash = createHash('sha256').update(await readFile(output)).digest('hex')
    await validate({ source: await asset(input), output: await asset(output), expectedHash: hash, signal: signal() })
}

test('the 3-hour boundary accepts portrait and landscape 4K60 and rejects longer movies', () => {
  const check = (duration: number, portrait: boolean) => {
    const format = { duration, start_time: 0, nb_streams: 1 }
    const video = { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', duration, start_time: 0,
      width: portrait ? 2160 : 3840, height: portrait ? 3840 : 2160, avg_frame_rate: '60/1', nb_frames: duration * 60 }
    return probeIssue({ format, streams: [video] }, { tags: {}, tracks: 1 })
  }
  assert.equal(check(10800, true), undefined)
  assert.equal(check(10800, false), undefined)
  assert.equal(check(10801, false), 'VIDEO_DURATION')
})

test('three hours at 2 fps passes the previous frame limit without adding frames', async t => {
  if (!available) return t.skip('FFmpeg and libx264 are required')
  await temporary(async dir => {
    const input = join(dir, 'long.mp4'), output = join(dir, 'output.mp4')
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=2:duration=10800', '-c:v', 'libx264',
      '-threads', '1', '-preset', 'ultrafast', '-crf', '0', '-movflags', '+faststart', input])
    const reasons: string[] = []
    const result = await compressVideo(input, { output, signal: signal(), onSkip: code => reasons.push(code) })
    assert.equal(result, 'encoded', reasons.join(','))
    const { streams } = await inspect(output)
    assert.equal(streams[0].avg_frame_rate, '2/1')
    assert.equal(Number(streams[0].nb_frames), 21600)
    await verifyVideo(input, output)
  })
})

const formats = [
  { encoder: 'libx264', args: ['-crf', '0'], rate: 60, audio: 'aac' },
  { encoder: 'libx265', args: ['-x265-params', 'pools=none:frame-threads=1:lossless=1'], rate: 24, audio: 'alac' },
  { encoder: 'libvpx-vp9', args: ['-lossless', '1', '-speed', '6'], rate: 30, audio: 'libmp3lame' },
  { encoder: 'libaom-av1', args: ['-crf', '0', '-cpu-used', '8'], rate: 50, audio: 'libopus' },
]
for (const { encoder, args, rate, audio } of formats) {
  test(`validates ${encoder} at ${rate} fps with ${audio} through worker and server`, async t => {
    if (!available) return t.skip('FFmpeg and libx264 are required')
    const { stdout } = await exec('ffmpeg', ['-hide_banner', '-encoders'])
    if (!stdout.includes(encoder) || !stdout.includes(audio)) return t.skip('Optional encoder missing')
    await temporary(async dir => {
      const input = join(dir, 'source.mp4'), output = join(dir, 'result.mp4')
      await ffmpeg(['-f', 'lavfi', '-i', `testsrc2=size=240x320:rate=${rate}:duration=2`,
        '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=2', '-c:v', encoder, '-threads:v', '1', ...args,
        '-c:a', audio, '-metadata', 'grouping=Events', '-movflags', '+faststart', input])
      const reasons: string[] = []
      const result = await compressVideo(input, { output, signal: signal(), onSkip: reason => reasons.push(reason) })
      assert.equal(result, 'encoded', reasons.join(','))
      const { streams, format } = await inspect(output)
      assert.equal(streams[0].avg_frame_rate, `${Math.min(rate, 30)}/1`)
      assert.equal(streams[1].codec_name, 'aac')
      assert.equal(format.tags.grouping, 'Events')
      await verifyVideo(input, output)
    })
  })
}

test('balanced output is playable, fast-start, and preserves tags and both AAC tracks', async t => {
  if (!available) return t.skip('FFmpeg and libx264 are required')
  await temporary(async dir => {
    const input = join(dir, 'input.mp4'), output = join(dir, 'output.mp4')
    // Ordinary libx264 inputs include an encoder-identification SEI.
    await makeVideo(input, { audio: true, sei: true })
    const original = await readFile(input)
    assert.equal(await compressVideo(input, { output, signal: signal() }), 'encoded')
    assert.deepEqual(await readFile(input), original)
    const bytes = await readFile(output)
    assert.ok(bytes.length > 0 && bytes.length * 100 <= original.length * 95)
    assert.ok(bytes.indexOf(Buffer.from('moov')) < bytes.indexOf(Buffer.from('mdat')))
    const before = await inspect(input), after = await inspect(output)
    assert.equal(after.streams.length, 3)
    assert.deepEqual(after.streams.map((s: any) => s.codec_name), ['h264', 'aac', 'aac'])
    assert.deepEqual(after.streams.slice(1).map((s: any) => s.tags.language), ['eng', 'fra'])
    for (const key of ['title', 'comment', 'creation_time']) assert.equal(after.format.tags[key], before.format.tags[key])
    assert.equal(await packetReport(input), await packetReport(output))
    await exec('ffmpeg', ['-v', 'error', '-i', output, '-map', '0', '-f', 'null', '-'], { timeout: 30_000 })
    await noPartials(dir)
  })
})

test('encoded output passes independent server-side validation', async t => {
  if (!available) return t.skip('FFmpeg and libx264 are required')
  await temporary(async dir => {
    const input = join(dir, 'input.mp4'), output = join(dir, 'output.mp4')
    await makeVideo(input)
    assert.equal(await compressVideo(input, { output, signal: signal() }), 'encoded')
    await verifyVideo(input, output)
  })
})

test('variable frame timestamps survive, or the worker conservatively skips', async t => {
  if (!available) return t.skip('FFmpeg and libx264 are required')
  await temporary(async dir => {
    const input = join(dir, 'vfr.mp4'), output = join(dir, 'vfr-output.mp4')
    await makeVideo(input, { vfr: true })
    const result = await compressVideo(input, { output, signal: signal() })
    assert.ok(result === 'encoded' || result === 'unsupported')
    if (result === 'encoded') {
      const times = async (file: string) => (await exec('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_frames',
        '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'csv=p=0', file])).stdout.split('\n')
        .map(line => Number(line.split(',')[0])).filter(Number.isFinite)
      const a = await times(input), b = await times(output)
      assert.equal(a.length, b.length)
      assert.ok(a.every((time, i) => Math.abs(time - b[i]) <= 0.001))
    } else await assert.rejects(stat(output), { code: 'ENOENT' })
    await noPartials(dir)
  })
})

test('does not lose opaque metadata, SEI, subtitle tracks, or HDR/10-bit video', async t => {
  if (!available) return t.skip('FFmpeg and libx264 are required')
  await temporary(async dir => {
    const clean = join(dir, 'clean.mp4')
    await makeVideo(clean, { audio: true })
    const unknown = join(dir, 'opaque.mp4')
    await copyFile(clean, unknown)
    // Unknown top-level UUID atom: ffprobe generally ignores such metadata.
    const uuid = Buffer.alloc(32); uuid.writeUInt32BE(uuid.length); uuid.write('uuid', 4); uuid.write('private', 24)
    await appendFile(unknown, uuid)
    const sei = join(dir, 'sei.mp4')
    await ffmpeg(['-i', clean, '-map', '0', '-c', 'copy', '-bsf:v',
      'h264_metadata=sei_user_data=00112233-4455-6677-8899-aabbccddeeff+private-payload', sei])
    const custom = join(dir, 'custom.mp4')
    await ffmpeg(['-i', clean, '-map', '0', '-c', 'copy', '-metadata', 'device_secret=do-not-lose', '-movflags', '+use_metadata_tags', custom])
    const subtitle = join(dir, 'subtitle.mp4'), srt = join(dir, 'subtitle.srt')
    await writeFile(srt, '1\n00:00:00,000 --> 00:00:01,000\nDo not lose me\n')
    await ffmpeg(['-i', clean, '-i', srt, '-map', '0', '-map', '1', '-c', 'copy', '-c:s', 'mov_text', subtitle])
    const hdr = join(dir, 'hdr.mp4')
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=15:duration=1', '-c:v', 'libx264', '-threads:v', '1',
      '-pix_fmt', 'yuv420p10le', '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc',
      '-bsf:v', 'filter_units=remove_types=6', hdr])
    for (const [index, input] of [unknown, sei, custom, subtitle, hdr].entries()) {
      const before = await readFile(input), output = join(dir, `skip-${index}.mp4`)
      const details: string[] = []
      assert.equal(await compressVideo(input, { output, signal: signal(), onSkip: detail => details.push(detail) }), 'unsupported')
      assert.equal(details.length, 1)
      if (input === sei) assert.deepEqual(details, ['VIDEO_SEI'])
      assert.deepEqual(await readFile(input), before)
      await assert.rejects(stat(output), { code: 'ENOENT' })
    }
    await noPartials(dir)
  })
})

test('low savings, oversized sparse inputs, symlinks and pre-aborts leave no output', async t => {
  if (!available) return t.skip('FFmpeg and libx264 are required')
  await temporary(async dir => {
    const small = join(dir, 'small.mp4'), output = join(dir, 'output.mp4')
    await makeVideo(small, { tiny: true })
    assert.equal(await compressVideo(small, { output, signal: signal() }), 'insufficient')
    await assert.rejects(stat(output), { code: 'ENOENT' })
    const large = join(dir, 'large.mp4')
    await writeFile(large, '')
    await truncate(large, 4 * 1024 * 1024 * 1024 + 1)
    assert.equal(await compressVideo(large, { output, signal: signal() }), 'unsupported')
    const alias = join(dir, 'alias.mp4')
    await symlink(small, alias)
    assert.equal(await compressVideo(alias, { output, signal: signal() }), 'unsupported')
    const controller = new AbortController(); controller.abort()
    await assert.rejects(compressVideo(small, { output, signal: controller.signal }), /aborted/)
    await noPartials(dir)
  })
})

test('resource arguments, cancellation and child reaping; existing outputs are never overwritten', async t => {
  if (!available) return t.skip('FFmpeg and libx264 are required')
  await temporary(async dir => {
    const input = join(dir, 'input.mp4'), output = join(dir, 'existing.mp4')
    await makeVideo(input)
    await writeFile(output, 'do not replace')
    await assert.rejects(compressVideo(input, { output, signal: signal() }), { code: 'EEXIST' })
    assert.equal(await readFile(output, 'utf8'), 'do not replace')
    await noPartials(dir)

    // Let the bitstream scan run normally, then block the actual encoder.
    const bin = join(dir, 'bin'); const pidFile = join(dir, 'pid'); const argsFile = join(dir, 'args')
    await import('node:fs/promises').then(fs => fs.mkdir(bin))
    const script = `#!/bin/sh\nprintf '%s\n' "$@" >> '${argsFile}'\ncase " $* " in *' h264_mp4toannexb'*) exec '${realFfmpeg}' "$@";; esac\necho $$ > '${pidFile}'\nexec /bin/sleep 60\n`
    await writeFile(join(bin, 'ffmpeg'), script, { mode: 0o755 })
    const oldPath = process.env.PATH
    process.env.PATH = `${bin}:${oldPath ?? ''}`
    const controller = new AbortController()
    const run = compressVideo(input, { output: join(dir, 'aborted.mp4'), signal: controller.signal })
    try {
      let pid = 0
      for (let i = 0; i < 400; i++) {
        try { pid = Number(await readFile(pidFile, 'utf8')); break } catch { await new Promise(resolve => setTimeout(resolve, 25)) }
      }
      assert.ok(pid > 0, 'encoder wrapper started')
      assert.equal((await readdir(dir)).some(name => name.startsWith('.video-compress-')), true)
      const args = (await readFile(argsFile, 'utf8')).split('\n')
      for (const arg of ['-max_alloc', '-max_pixels', '-max_streams', '-protocol_whitelist', '-format_whitelist',
        '-threads', '-threads:v', '-filter_threads', '-fs', '-fps_mode', '-movflags']) assert.ok(args.includes(arg), arg)
      assert.ok(args.includes(String((await stat(input)).size)), 'output size bounded near input size')
      controller.abort()
      await assert.rejects(run, /aborted/)
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
      await assert.rejects(stat(join(dir, 'aborted.mp4')), { code: 'ENOENT' })
      await noPartials(dir)
    } finally {
      controller.abort()
      await run.catch(() => {})
      process.env.PATH = oldPath
    }
  })
})
