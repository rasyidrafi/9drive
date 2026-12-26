import assert from 'node:assert/strict'
import childProcess, { execFile, execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { directFromPrefix, renderVideo, runVideoTool } from '../src/modules/renditions/video.js'

const exec = promisify(execFile)
const signal = () => new AbortController().signal
const originalGpu = process.env.RENDITION_GPU, originalTiers = process.env.RENDITION_TIERS
let available = false, realFfmpeg = '', rotationSupported = false
test.before(async () => {
  delete process.env.RENDITION_GPU; delete process.env.RENDITION_TIERS
  try {
    await exec('ffprobe', ['-version'])
    const { stdout } = await exec('ffmpeg', ['-hide_banner', '-encoders'])
    available = stdout.includes('libx264') && stdout.includes('libwebp')
    realFfmpeg = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim()
    rotationSupported = (await exec('ffmpeg', ['-h', 'full'], { maxBuffer: 4 * 1024 * 1024 })).stdout.includes('-display_rotation')
  } catch { /* The real binaries and encoders are optional on developer machines. */ }
})
test.after(() => {
  if (originalGpu === undefined) delete process.env.RENDITION_GPU; else process.env.RENDITION_GPU = originalGpu
  if (originalTiers === undefined) delete process.env.RENDITION_TIERS; else process.env.RENDITION_TIERS = originalTiers
})
async function temporary(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'rendition-video-test-'))
  try { await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}
async function ffmpeg(args: string[]): Promise<void> {
  await exec('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', '-y', ...args], { timeout: 90_000, maxBuffer: 2 * 1024 * 1024 })
}
async function fixture(path: string, options: { width?: number; height?: number; duration?: number; audio?: boolean; compatible?: boolean; faststart?: boolean } = {}) {
  const width = options.width ?? 320, height = options.height ?? 180, duration = options.duration ?? 2
  await ffmpeg(['-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=10:duration=${duration}`,
    ...(options.audio ? ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${duration}`] : []),
    '-map', '0:v:0', ...(options.audio ? ['-map', '1:a:0'] : []),
    '-c:v', options.compatible ? 'libx264' : 'mpeg4', '-threads:v', '1',
    ...(options.compatible ? ['-preset', 'ultrafast', '-pix_fmt', 'yuv420p'] : ['-q:v', '5']),
    ...(options.audio ? ['-c:a', 'aac', '-threads:a', '1'] : []),
    ...(options.faststart ? ['-movflags', '+faststart'] : []), path])
}
test('MP4 preflight uses leading metadata and the full size, not the truncated probe bitrate', async t => {
  if (!available) return t.skip('FFmpeg required')
  await temporary(async dir => {
    const input = join(dir, 'movie.mp4'), prefix = join(dir, 'prefix')
    await fixture(input, { compatible: true, faststart: true, duration: 35, audio: true })
    const source = await readFile(input)
    await writeFile(prefix, source.subarray(0, 256 * 1024))
    assert.ok(source.length > 256 * 1024)
    assert.equal(await directFromPrefix(prefix, { total: BigInt(source.length), signal: signal() }), true)
    assert.equal(await directFromPrefix(prefix, { total: 100_000_000n, signal: signal() }), false)
    await writeFile(prefix, source.subarray(0, 128))
    assert.equal(await directFromPrefix(prefix, { total: BigInt(source.length), signal: signal() }), false)
  })
})

async function inspect(path: string): Promise<any> {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_streams', '-show_format', '-of', 'json', path])
  return JSON.parse(stdout)
}
async function keyframes(path: string): Promise<number[]> {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', 'v:0',
    '-show_packets', '-show_entries', 'packet=pts_time,flags', '-of', 'json', path])
  const packets = JSON.parse(stdout).packets as { pts_time: string; flags: string }[]
  return packets.filter(p => p.flags.includes('K')).map(p => Number(p.pts_time))
}
async function frameTimes(path: string): Promise<number[]> {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', 'v:0',
    '-show_frames', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', path])
  return (JSON.parse(stdout).frames as { best_effort_timestamp_time: string }[]).map(frame => Number(frame.best_effort_timestamp_time))
}
async function firstAudioTime(path: string): Promise<number> {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', 'a:0',
    '-show_packets', '-show_entries', 'packet=pts_time', '-of', 'json', path])
  return Number(JSON.parse(stdout).packets[0].pts_time)
}
async function noWork(dir: string): Promise<void> {
  const names = await readdir(dir).catch(() => [])
  assert.equal(names.some(n => n.startsWith('.video-')), false)
}
async function hash(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}
function parts(text: string): { names: string[]; durations: number[] } {
  const lines = text.trim().split('\n')
  return { names: lines.filter(line => line && !line.startsWith('#')),
    durations: lines.filter(line => line.startsWith('#EXTINF:')).map(line => Number(line.slice(8).split(',')[0])) }
}

test('compatible fast-start original gets a real poster without a transcode', async t => {
  if (!available) return t.skip('FFmpeg, ffprobe, libx264 and libwebp required')
  await temporary(async dir => {
    const input = join(dir, 'original ; safe.mp4'), out = join(dir, 'out')
    await fixture(input, { compatible: true, audio: true, faststart: true })
    const before = await hash(input)
    assert.deepEqual(await renderVideo(input, { outputDir: out, signal: signal() }), { state: 'original', poster: 'poster.webp' })
    assert.equal(await hash(input), before)
    const image = await sharp(join(out, 'poster.webp')).metadata()
    assert.equal(image.format, 'webp'); assert.equal(image.width, 320); assert.equal(image.height, 180)
    assert.deepEqual(await readdir(out), ['poster.webp'])
  })
})

test('tail-moov MP4 and compatible Matroska are copied to fast-start MP4, not re-encoded', async t => {
  if (!available) return t.skip('FFmpeg and encoders required')
  await temporary(async dir => {
    const source = join(dir, 'tail.mp4'), mkv = join(dir, 'source.mkv')
    await fixture(source, { compatible: true, audio: true })
    const tail = await readFile(source)
    assert.ok(tail.indexOf('mdat') < tail.indexOf('moov'))
    await ffmpeg(['-i', source, '-map', '0', '-c', 'copy', mkv])
    for (const [i, input] of [source, mkv].entries()) {
      const out = join(dir, `out-${i}`), before = await hash(input)
      assert.deepEqual(await renderVideo(input, { outputDir: out, signal: signal() }), { state: 'ready', remux: 'preview.mp4', poster: 'poster.webp' })
      assert.equal(await hash(input), before)
      const preview = join(out, 'preview.mp4'), data = await readFile(preview)
      assert.ok(data.indexOf('moov') < data.indexOf('mdat'))
      assert.deepEqual((await inspect(preview)).streams.map((s: any) => s.codec_name), ['h264', 'aac'])
      await ffmpeg(['-i', preview, '-map', '0', '-f', 'null', '-'])
      await noWork(out)
    }
  })
})

test('real fMP4 HLS ladder has aligned keyframes, audio, playable segments and relative resources', async t => {
  if (!available) return t.skip('FFmpeg and encoders required')
  await temporary(async dir => {
    const input = join(dir, 'unsupported.mp4'), out = join(dir, 'out')
    await fixture(input, { width: 426, height: 720, duration: 9, audio: true })
    const before = await hash(input)
    assert.deepEqual(await renderVideo(input, { outputDir: out, signal: signal() }), { state: 'ready', hls: 'hls/master.m3u8', poster: 'poster.webp' })
    assert.equal(await hash(input), before)
    const master = await readFile(join(out, 'hls/master.m3u8'), 'utf8')
    assert.deepEqual(parts(master).names, ['480p/playlist.m3u8', '720p/playlist.m3u8'])
    assert.match(master, /RESOLUTION=284x480/); assert.match(master, /RESOLUTION=426x720/)
    assert.match(master, /#EXT-X-INDEPENDENT-SEGMENTS/)
    assert.match(master, /CODECS="avc1\.[0-9a-f]{6},mp4a\.40\.2"/)
    const boundaries: number[][] = [], keys: number[][] = []
    for (const height of [480, 720]) {
      const path = join(out, `hls/${height}p/playlist.m3u8`), playlist = await readFile(path, 'utf8')
      assert.match(playlist, /#EXT-X-MAP:URI="init.mp4"/); assert.match(playlist, /#EXT-X-ENDLIST/)
      const { names, durations } = parts(playlist)
      assert.equal(names.length, 3); assert.equal(durations.length, 3)
      assert.ok(Math.abs(durations.reduce((a, b) => a + b, 0) - 9) < 0.3)
      for (const name of ['init.mp4', ...names]) assert.ok((await stat(join(out, `hls/${height}p`, name))).size > 0)
      const report = await inspect(path)
      assert.deepEqual(report.streams.map((s: any) => s.codec_name), ['h264', 'aac'])
      const v = report.streams[0]
      assert.equal(v.height, height); assert.equal(v.pix_fmt, 'yuv420p')
      boundaries.push(durations); keys.push(await keyframes(path))
      await ffmpeg(['-protocol_whitelist', 'file,pipe', '-i', path, '-ss', '4', '-map', '0', '-f', 'null', '-'])
    }
    assert.deepEqual(boundaries[0], boundaries[1]); assert.deepEqual(keys[0], keys[1])
    assert.ok(keys[0].length >= 3)
    assert.ok(Math.abs(keys[0][1] - keys[0][0] - 4) < 0.11)
    await noWork(out)
  })
})

test('modest-bitrate long MP4 stays original but a real high-bitrate long MP4 gets HLS', async t => {
  if (!available) return t.skip('FFmpeg and encoders required')
  await temporary(async dir => {
    const low = join(dir, 'low.mp4'), high = join(dir, 'high.mp4')
    await fixture(low, { width: 80, height: 60, duration: 31, compatible: true, faststart: true })
    assert.deepEqual(await renderVideo(low, { outputDir: join(dir, 'low-out'), signal: signal() }), { state: 'original', poster: 'poster.webp' })
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=80x60:rate=10:duration=31', '-c:v', 'libx264', '-threads:v', '1',
      '-preset', 'ultrafast', '-b:v', '5M', '-minrate', '5M', '-maxrate', '5M', '-bufsize', '5M',
      '-x264-params', 'nal-hrd=cbr:force-cfr=1', '-movflags', '+faststart', high])
    assert.ok(Number((await inspect(high)).format.bit_rate) > 4_000_000)
    const result = await renderVideo(high, { outputDir: join(dir, 'high-out'), signal: signal() })
    assert.equal(result.state, 'ready'); assert.equal(result.hls, 'hls/master.m3u8'); assert.equal(result.remux, undefined)
    assert.deepEqual(parts(await readFile(join(dir, 'high-out/hls/master.m3u8'), 'utf8')).names, ['60p/playlist.m3u8'])
  })
})

test('variable-frame-rate video retains frame timing, aligned variants, and audio sync', async t => {
  if (!available) return t.skip('FFmpeg and encoders required')
  await temporary(async dir => {
    const input = join(dir, 'variable.mp4'), out = join(dir, 'out')
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=426x720:rate=10:duration=9',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=9', '-map', '0:v', '-map', '1:a',
      '-vf', 'select=not(mod(n\\,3))+not(mod(n\\,11))', '-fps_mode:v', 'vfr',
      '-c:v', 'mpeg4', '-c:a', 'aac', '-threads:v', '1', input])
    await renderVideo(input, { outputDir: out, signal: signal() })
    const before = await frameTimes(input), originalAudioOffset = (await firstAudioTime(input)) - before[0]
    assert.ok(before.length > 20)
    const keys: number[][] = []
    for (const height of [480, 720]) {
      const playlist = join(out, `hls/${height}p/playlist.m3u8`)
      const after = await frameTimes(playlist)
      assert.equal(after.length, before.length)
      assert.ok(before.every((time, i) => Math.abs((after[i] - after[0]) - (time - before[0])) < 0.01))
      assert.ok(Math.abs(((await firstAudioTime(playlist)) - after[0]) - originalAudioOffset) < 0.03)
      keys.push(await keyframes(playlist))
    }
    assert.deepEqual(keys[0], keys[1])
  })
})

test('optional tiers are filtered to source size; tiny silent sources get one non-upscaled variant', async t => {
  if (!available) return t.skip('FFmpeg and encoders required')
  const previous = process.env.RENDITION_TIERS
  process.env.RENDITION_TIERS = '1080,360,720,480,360'
  try {
    await temporary(async dir => {
      for (const [height, expected] of [[600, ['360p/playlist.m3u8', '480p/playlist.m3u8']], [120, ['120p/playlist.m3u8']]] as const) {
        const input = join(dir, `${height}.mp4`), out = join(dir, `${height}-out`)
        await fixture(input, { width: height === 600 ? 400 : 160, height, duration: 1 })
        const result = await renderVideo(input, { outputDir: out, signal: signal() })
        assert.equal(result.state, 'ready'); assert.equal(result.hls, 'hls/master.m3u8')
        assert.deepEqual(parts(await readFile(join(out, result.hls!), 'utf8')).names, expected)
        for (const name of expected) {
          const report = await inspect(join(out, 'hls', name))
          assert.equal(report.streams.length, 1); assert.equal(report.streams[0].codec_name, 'h264')
          assert.ok(report.streams[0].height <= height)
        }
      }
    })
  } finally { if (previous === undefined) delete process.env.RENDITION_TIERS; else process.env.RENDITION_TIERS = previous }
})

test('all four configured tiers including 1080p are produced when the source supports them', async t => {
  if (!available) return t.skip('FFmpeg and encoders required')
  const previous = process.env.RENDITION_TIERS
  process.env.RENDITION_TIERS = '360,480,720,1080'
  try {
    await temporary(async dir => {
      const input = join(dir, 'source.mp4'), out = join(dir, 'out')
      await fixture(input, { width: 640, height: 1080, duration: 0.5 })
      await renderVideo(input, { outputDir: out, signal: signal() })
      const expected = [360, 480, 720, 1080]
      assert.deepEqual(parts(await readFile(join(out, 'hls/master.m3u8'), 'utf8')).names,
        expected.map(height => `${height}p/playlist.m3u8`))
      for (const height of expected) {
        const stream = (await inspect(join(out, `hls/${height}p/playlist.m3u8`))).streams[0]
        assert.equal(stream.height, height)
        assert.ok(stream.width <= 640)
      }
    })
  } finally { if (previous === undefined) delete process.env.RENDITION_TIERS; else process.env.RENDITION_TIERS = previous }
})

test('one-frame sources get a poster, and anamorphic posters and HLS keep display aspect', async t => {
  if (!available) return t.skip('FFmpeg and encoders required')
  await temporary(async dir => {
    const single = join(dir, 'one.mp4'), singleOut = join(dir, 'one-out')
    await fixture(single, { duration: 0.1 })
    assert.equal((await renderVideo(single, { outputDir: singleOut, signal: signal() })).poster, 'poster.webp')
    assert.equal((await sharp(join(singleOut, 'poster.webp')).metadata()).format, 'webp')
    const input = join(dir, 'anamorphic.mp4'), out = join(dir, 'anamorphic-out')
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=400x300:rate=10:duration=1', '-vf', 'setsar=2/1',
      '-c:v', 'mpeg4', '-threads:v', '1', input])
    await renderVideo(input, { outputDir: out, signal: signal() })
    const poster = await sharp(join(out, 'poster.webp')).metadata()
    assert.equal(poster.width, 400); assert.equal(poster.height, 150)
    const video = (await inspect(join(out, 'hls/300p/playlist.m3u8'))).streams[0]
    assert.equal(video.width, 400); assert.equal(video.height, 300); assert.equal(video.sample_aspect_ratio, '2:1')
  })
})

test('unsupported audio is converted to AAC even when the H.264 video is compatible', async t => {
  if (!available) return t.skip('FFmpeg and encoders required')
  await temporary(async dir => {
    const input = join(dir, 'audio.mkv'), out = join(dir, 'out')
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:v', 'libx264', '-threads:v', '1',
      '-c:a', 'mp2', input])
    const before = await inspect(input)
    assert.deepEqual(before.streams.map((stream: any) => stream.codec_name), ['h264', 'mp2'])
    const result = await renderVideo(input, { outputDir: out, signal: signal() })
    assert.equal(result.hls, 'hls/master.m3u8'); assert.equal(result.remux, undefined)
    const after = await inspect(join(out, 'hls/180p/playlist.m3u8'))
    assert.deepEqual(after.streams.map((stream: any) => stream.codec_name), ['h264', 'aac'])
  })
})

test('rotated silent video is physically rotated, retains aspect and has no duplicate rung', async t => {
  if (!available || !rotationSupported) return t.skip('FFmpeg with display rotation required')
  await temporary(async dir => {
    const base = join(dir, 'base.mp4'), input = join(dir, 'rotated.mp4'), out = join(dir, 'out')
    await fixture(base, { width: 640, height: 360, duration: 2 })
    await ffmpeg(['-display_rotation', '90', '-i', base, '-c', 'copy', input])
    const source = await inspect(input)
    assert.equal(source.streams[0].side_data_list[0].rotation, 90)
    await renderVideo(input, { outputDir: out, signal: signal() })
    assert.deepEqual(parts(await readFile(join(out, 'hls/master.m3u8'), 'utf8')).names, ['480p/playlist.m3u8'])
    const video = (await inspect(join(out, 'hls/480p/playlist.m3u8'))).streams[0]
    assert.equal(video.width, 270); assert.equal(video.height, 480)
    assert.ok(!video.side_data_list?.some((side: any) => side.rotation))
    const image = await sharp(join(out, 'poster.webp')).metadata()
    assert.equal(image.width, 360); assert.equal(image.height, 640)
  })
})

test('failed NVENC is cleaned up and CPU encodes all tiers', async t => {
  if (!available) return t.skip('FFmpeg and encoders required')
  await temporary(async dir => {
    const input = join(dir, 'source.mp4'), out = join(dir, 'out'), bin = join(dir, 'bin'), log = join(dir, 'calls')
    await fixture(input, { width: 426, height: 720, duration: 1 })
    await mkdir(bin)
    const script = `#!/bin/sh\nprintf '%s\n' "$*" >> '${log}'\ncase " $* " in *' h264_nvenc '*) for last; do :; done; d=\$(dirname "$last"); printf junk > "$d/segment-9999.m4s"; exit 1;; esac\nexec '${realFfmpeg}' "$@"\n`
    await writeFile(join(bin, 'ffmpeg'), script, { mode: 0o755 })
    const oldPath = process.env.PATH, oldGpu = process.env.RENDITION_GPU
    process.env.PATH = `${bin}:${oldPath ?? ''}`; process.env.RENDITION_GPU = 'nvenc'
    try {
      assert.equal((await renderVideo(input, { outputDir: out, signal: signal() })).state, 'ready')
      const calls = (await readFile(log, 'utf8')).trim().split('\n')
      assert.equal(calls.filter(line => line.includes('h264_nvenc')).length, 1)
      assert.equal(calls.filter(line => line.includes('libx264')).length, 2)
      assert.ok(!(await readdir(join(out, 'hls/480p'))).includes('segment-9999.m4s'))
      await noWork(out)
    } finally {
      if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath
      if (oldGpu === undefined) delete process.env.RENDITION_GPU; else process.env.RENDITION_GPU = oldGpu
    }
  })
})

test('pre-abort, invalid tiers, output collisions and malformed inputs do not publish', async t => {
  if (!available) return t.skip('FFmpeg and encoders required')
  await temporary(async dir => {
    const input = join(dir, 'input.mp4'), out = join(dir, 'out'), invalid = join(dir, 'invalid.mp4')
    await fixture(input, { duration: 1 }); await writeFile(invalid, 'not a movie')
    const controller = new AbortController(); controller.abort()
    await assert.rejects(renderVideo(input, { outputDir: out, signal: controller.signal }), /aborted/)
    await assert.rejects(renderVideo(invalid, { outputDir: out, signal: signal() }), /probe failed/)
    const old = process.env.RENDITION_TIERS; process.env.RENDITION_TIERS = '480,999'
    try { await assert.rejects(renderVideo(input, { outputDir: out, signal: signal() }), /RENDITION_TIERS/) }
    finally { if (old === undefined) delete process.env.RENDITION_TIERS; else process.env.RENDITION_TIERS = old }
    await mkdir(out); await writeFile(join(out, 'poster.webp'), 'existing')
    await assert.rejects(renderVideo(input, { outputDir: out, signal: signal() }), { code: 'EEXIST' })
    assert.equal(await readFile(join(out, 'poster.webp'), 'utf8'), 'existing')
    assert.deepEqual(await readdir(out), ['poster.webp'])
    const hlsOut = join(dir, 'hls-collision')
    await mkdir(join(hlsOut, 'hls'), { recursive: true })
    await writeFile(join(hlsOut, 'hls', 'master.m3u8'), 'existing master')
    await assert.rejects(renderVideo(input, { outputDir: hlsOut, signal: signal() }), { code: 'EEXIST' })
    assert.equal(await readFile(join(hlsOut, 'hls', 'master.m3u8'), 'utf8'), 'existing master')
    assert.deepEqual(await readdir(hlsOut), ['hls'])
  })
})

test('cancellation kills and reaps the encoder, removes staging and never changes the input', async t => {
  if (!available) return t.skip('FFmpeg and encoders required')
  await temporary(async dir => {
    const input = join(dir, 'source.mp4'), out = join(dir, 'out'), bin = join(dir, 'bin'), pidFile = join(dir, 'pid')
    await fixture(input, { duration: 2 }); const before = await hash(input); await mkdir(bin)
    const script = `#!/bin/sh\ncase " $* " in *' libx264 '*) echo $$ > '${pidFile}'; exec /bin/sleep 60;; esac\nexec '${realFfmpeg}' "$@"\n`
    await writeFile(join(bin, 'ffmpeg'), script, { mode: 0o755 })
    const oldPath = process.env.PATH, oldGpu = process.env.RENDITION_GPU
    process.env.PATH = `${bin}:${oldPath ?? ''}`; delete process.env.RENDITION_GPU
    const controller = new AbortController(), running = renderVideo(input, { outputDir: out, signal: controller.signal })
    try {
      let pid = 0
      for (let i = 0; i < 400; i++) {
        try { pid = Number(await readFile(pidFile, 'utf8')); break } catch { await new Promise(resolve => setTimeout(resolve, 25)) }
      }
      assert.ok(pid > 0, 'encoder started')
      controller.abort()
      await assert.rejects(running, /aborted/)
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
      assert.equal(await hash(input), before)
      assert.deepEqual(await readdir(out), [])
      await noWork(out)
    } finally {
      controller.abort(); await running.catch(() => {})
      if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath
      if (oldGpu === undefined) delete process.env.RENDITION_GPU; else process.env.RENDITION_GPU = oldGpu
    }
  })
})

test('source replacement during encode prevents publication', async t => {
  if (!available) return t.skip('FFmpeg and encoders required')
  await temporary(async dir => {
    const input = join(dir, 'source.mp4'), out = join(dir, 'out'), bin = join(dir, 'bin'), pidFile = join(dir, 'pid')
    await fixture(input, { duration: 1 }); await mkdir(bin)
    const script = `#!/bin/sh\ncase " $* " in *' libx264 '*) echo $$ > '${pidFile}'; kill -STOP $$;; esac\nexec '${realFfmpeg}' "$@"\n`
    await writeFile(join(bin, 'ffmpeg'), script, { mode: 0o755 })
    const oldPath = process.env.PATH, oldGpu = process.env.RENDITION_GPU
    process.env.PATH = `${bin}:${oldPath ?? ''}`; delete process.env.RENDITION_GPU
    const controller = new AbortController(), running = renderVideo(input, { outputDir: out, signal: controller.signal })
    let pid = 0
    try {
      for (let i = 0; i < 400; i++) {
        try { pid = Number(await readFile(pidFile, 'utf8')); break } catch { await new Promise(resolve => setTimeout(resolve, 25)) }
      }
      assert.ok(pid > 0)
      await utimes(input, new Date('2020-01-01'), new Date('2020-01-01'))
      process.kill(pid, 'SIGCONT')
      await assert.rejects(running, /input changed/)
      assert.deepEqual(await readdir(out), [])
    } finally {
      controller.abort(); if (pid) { try { process.kill(pid, 'SIGCONT') } catch { /* already exited */ } }
      await running.catch(() => {})
      if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath
      if (oldGpu === undefined) delete process.env.RENDITION_GPU; else process.env.RENDITION_GPU = oldGpu
    }
  })
})

test('rendition abort during spawn waits for the tool to close, even if kill emits an error', async t => {
  const controller = new AbortController()
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill: t.mock.fn((signal: string): boolean => child.emit('error', new Error(`failed ${signal}`))),
  })
  t.mock.method(childProcess, 'spawn', () => {
    controller.abort()
    return child
  })
  const result = runVideoTool('ffprobe', { args: [], signal: controller.signal, timeout: 5000 })
  const rejected = assert.rejects(result, /video rendition aborted/)
  assert.deepEqual(child.kill.mock.calls.map(call => call.arguments), [['SIGKILL']])
  const state = await Promise.race([result.then(() => 'done', () => 'failed'), new Promise(resolve => setImmediate(() => resolve('waiting')))])
  assert.equal(state, 'waiting')
  child.emit('close', null)
  await rejected
})
