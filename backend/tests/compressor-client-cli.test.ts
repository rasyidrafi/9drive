import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { loadConfiguration } from '../src/scripts/compression-worker.js'
import { encoderArgs, videoOutput, videoSettings } from '../src/modules/compressor/normalize-video.js'

test('CPU H.264 uses x264 CRF with fast-start MP4 and AAC settings', () => {
  const env = { VIDEO_ENCODER: 'libx264', VIDEO_THREADS: '3' }
  const settings = videoSettings(env)
  assert.deepEqual(settings, { encoder: 'libx264', preset: 'veryfast', crf: 26, threads: 3 })
  assert.deepEqual(videoOutput(settings.encoder), { mime: 'video/mp4', audio: 'aac' })
  assert.deepEqual(encoderArgs(settings), ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-bsf:v', 'filter_units=remove_types=6'])
  assert.throws(() => videoSettings({ ...env, VIDEO_PRESET: 'p7' }), /Invalid VIDEO_PRESET/)
  assert.throws(() => videoSettings({ ...env, VIDEO_CRF: '52' }), /Invalid VIDEO_CRF/)
})

test('video configuration validates encoder-specific limits and constructs encoder arguments', () => {
  assert.deepEqual(videoSettings({}), { encoder: 'libsvtav1', preset: '7', crf: 37, threads: 2 })
  const aom = videoSettings({ VIDEO_ENCODER: 'libaom-av1', VIDEO_PRESET: '8', VIDEO_CRF: '63', VIDEO_THREADS: '4' })
  assert.deepEqual(encoderArgs(aom), ['-c:v', 'libaom-av1', '-row-mt', '1', '-cpu-used', '8', '-crf', '63'])
  for (const encoder of ['hevc_nvenc', 'h264_nvenc']) {
    const settings = videoSettings({ VIDEO_ENCODER: encoder, VIDEO_PRESET: 'p1' })
    assert.deepEqual(videoOutput(settings.encoder), { mime: 'video/mp4', audio: 'aac' })
    assert.deepEqual(encoderArgs(settings), ['-c:v', encoder, '-preset', 'p1', '-rc', 'vbr', '-cq', '24',
      '-bsf:v', encoder === 'hevc_nvenc' ? 'filter_units=remove_types=39|40' : 'filter_units=remove_types=6'])
    assert.throws(() => videoSettings({ VIDEO_ENCODER: encoder, VIDEO_PRESET: '13' }))
  }
  const nvenc = videoSettings({ VIDEO_ENCODER: 'av1_nvenc', VIDEO_PRESET: 'p7', VIDEO_CRF: '40', VIDEO_THREADS: '3' })
  assert.deepEqual(encoderArgs(nvenc), ['-c:v', 'av1_nvenc', '-preset', 'p7', '-rc', 'vbr', '-cq', '40'])
  assert.deepEqual(encoderArgs(videoSettings({ VIDEO_THREADS: '4' })),
    ['-c:v', 'libsvtav1', '-preset', '7', '-svtav1-params', 'lp=4', '-crf', '37'])
  for (const env of [
    { VIDEO_ENCODER: 'vp9_nvenc' }, { VIDEO_PRESET: '14' }, { VIDEO_ENCODER: 'libaom-av1', VIDEO_PRESET: '9' },
    { VIDEO_ENCODER: 'av1_nvenc', VIDEO_PRESET: '7' }, { VIDEO_ENCODER: 'av1_nvenc', VIDEO_CRF: '52' },
    { VIDEO_CRF: '-1' }, { VIDEO_ENCODER: 'libx264', VIDEO_CRF: '0' }, { VIDEO_CRF: '64' }, { VIDEO_THREADS: '0' }, { VIDEO_THREADS: '65' }, { VIDEO_THREADS: '1.5' },
  ]) assert.throws(() => videoSettings(env), /Invalid VIDEO_/)
})

const backendRoot = dirname(__dirname)

async function temporary(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), '9drive-compressor-cli-test-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('loadConfiguration defaults image on, video off, honors env booleans and token sources', async () => {
  const dir = await temporary()
  const tokenFile = join(dir, 'token')
  await writeFile(tokenFile, 'file-token\n', { mode: 0o600 })

  assert.deepEqual(await loadConfiguration({
    COMPRESSION_API_URL: 'http://127.0.0.1:1234/worker/v2/compression',
    COMPRESSION_WORKER_TOKEN: 'env-token',
  } as NodeJS.ProcessEnv), {
    apiUrl: 'http://127.0.0.1:1234/worker/v2/compression',
    token: 'env-token',
    tasks: ['image.compress'],
  })

  assert.deepEqual(await loadConfiguration({
    COMPRESSION_WORKER_TOKEN_FILE: tokenFile,
    COMPRESSION_VIDEO_ENABLED: 'true',
  } as NodeJS.ProcessEnv), {
    apiUrl: 'http://backend:4000/worker/v2/compression',
    token: 'file-token',
    tasks: ['image.compress', 'video.compress'],
  })

  assert.deepEqual(await loadConfiguration({
    COMPRESSION_WORKER_TOKEN: 'direct',
    COMPRESSION_WORKER_TOKEN_FILE: tokenFile,
    COMPRESSION_IMAGE_ENABLED: 'false',
    COMPRESSION_VIDEO_ENABLED: 'true',
  } as NodeJS.ProcessEnv), {
    apiUrl: 'http://backend:4000/worker/v2/compression',
    token: 'direct',
    tasks: ['video.compress'],
  })

  for (const value of ['0', 'false', 'FALSE', 'no', 'off']) {
    const config = await loadConfiguration({
      COMPRESSION_WORKER_TOKEN: 'x',
      COMPRESSION_IMAGE_ENABLED: value,
      COMPRESSION_VIDEO_ENABLED: 'true',
    } as NodeJS.ProcessEnv)
    assert.deepEqual(config.tasks, ['video.compress'])
  }

  await assert.rejects(loadConfiguration({
    COMPRESSION_WORKER_TOKEN: 'x', COMPRESSION_IMAGE_ENABLED: 'false',
  } as NodeJS.ProcessEnv), /No compression task is enabled/)
  await assert.rejects(loadConfiguration({} as NodeJS.ProcessEnv), /Missing compression worker credential/)
  await assert.rejects(loadConfiguration({
    COMPRESSION_WORKER_TOKEN: 'x', COMPRESSION_IMAGE_ENABLED: 'maybe',
  } as NodeJS.ProcessEnv), /Invalid boolean configuration/)
  const emptyFile = join(dir, 'empty')
  await writeFile(emptyFile, ' \n')
  await assert.rejects(loadConfiguration({
    COMPRESSION_WORKER_TOKEN_FILE: emptyFile,
  } as NodeJS.ProcessEnv), /Missing compression worker credential/)
  await assert.rejects(loadConfiguration({
    COMPRESSION_WORKER_TOKEN_FILE: join(dir, 'missing'),
  } as NodeJS.ProcessEnv), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
})

test('standalone CLI process reads the token file, advertises configured tasks and shuts down on SIGTERM', async () => {
  const dir = await temporary()
  const tokenFile = join(dir, 'token')
  await writeFile(tokenFile, 'cli-token\n', { mode: 0o600 })
  const heartbeats: unknown[] = []
  let resolveHeartbeat!: () => void
  const gotHeartbeat = new Promise<void>(resolve => { resolveHeartbeat = resolve })
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const path = (req.url ?? '').replace('/worker/v2/compression', '')
    assert.equal(req.headers.authorization, 'Bearer cli-token')
    if (path === '/heartbeat') {
      heartbeats.push(JSON.parse(Buffer.concat(chunks).toString()))
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
      resolveHeartbeat()
    } else if (path === '/claim') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ job: null }))
    } else {
      throw new Error(`unexpected ${req.method} ${path}`)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')

  const child = spawn(process.execPath, ['src/scripts/compression-worker.ts'], {
    cwd: backendRoot,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      COMPRESSION_API_URL: `http://127.0.0.1:${address.port}/worker/v2/compression`,
      COMPRESSION_WORKER_TOKEN_FILE: tokenFile,
      COMPRESSION_VIDEO_ENABLED: 'true',
      WORKER_SCRATCH_BYTES: String(768 * 1024 * 1024),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  onTestFinished(() => { if (child.exitCode === null) child.kill('SIGKILL') })

  const heartbeat = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`CLI heartbeat timed out: ${stderr}`)), 8_000)
    gotHeartbeat.then(() => { clearTimeout(timer); resolve() }, reject)
  })
  await heartbeat
  const heartbeatBody = heartbeats[0] as { protocolVersion: number; capabilities: { tasks: string[]; concurrency: number; resources: { activeJobs: number; hostId: string }; capabilities: { mimeTypes: string[]; maxInputBytes: Record<string, string>; encoders: string[]; outputFormats: string[] } } }
  assert.equal(heartbeatBody.protocolVersion, 2)
  assert.deepEqual(heartbeatBody.capabilities.tasks, ['image.compress', 'video.compress'])
  assert.equal(heartbeatBody.capabilities.concurrency, 1)
  assert.equal(heartbeatBody.capabilities.resources.activeJobs, 0)
  assert.ok(heartbeatBody.capabilities.resources.hostId)
  assert.ok(heartbeatBody.capabilities.capabilities.mimeTypes.includes('image/jpeg'))
  assert.ok(heartbeatBody.capabilities.capabilities.mimeTypes.includes('video/mp4'))
  assert.deepEqual(heartbeatBody.capabilities.capabilities.encoders, ['libsvtav1', 'libopus'])
  assert.deepEqual(heartbeatBody.capabilities.capabilities.outputFormats, ['image/webp', 'image/avif', 'video/webm'])
  assert.equal(heartbeatBody.capabilities.capabilities.maxInputBytes['image.compress'], String(128 * 1024 * 1024))
  assert.equal(heartbeatBody.capabilities.capabilities.maxInputBytes['video.compress'], String(128 * 1024 * 1024))
  assert.equal(stderr, '')

  const exited = once(child, 'exit')
  child.kill('SIGTERM')
  const [code, signal] = await exited
  assert.equal(signal, null)
  assert.equal(code, 0, stderr)
})

test('multiple video profiles advertise titles without encoder arguments and route only matching claims', async () => {
  const { videoProfiles } = await import('../src/modules/compressor/video-profiles.js')
  const { supportsCompression } = await import('../src/modules/compression/capabilities.js')
  const { claimFrom } = await import('../src/modules/compressor/client-protocol.js')
  const balance = { id: 'default', title: 'Balance', description: 'H.264' }
  const efficient = { id: 'efficient', title: 'Efficient', description: 'Overnight AV1' }
  const { profiles, settings } = videoProfiles({ VIDEO_ENCODER: 'libx264', VIDEO_THREADS: '3', VIDEO_PROFILES: JSON.stringify([
    balance, { ...efficient, encoder: 'libsvtav1', preset: '7', crf: 43 },
  ]) })
  assert.deepEqual(profiles, [balance, efficient])
  assert.deepEqual(settings.map(item => [item.encoder, item.crf, item.threads]), [['libx264', 26, 3], ['libsvtav1', 43, 3]])
  assert.throws(() => videoProfiles({ VIDEO_PROFILES: JSON.stringify([balance, balance]) }))
  const candidate = { task: 'video.compress', mimeType: 'video/mp4', originalBytes: 10n, profileId: 'efficient' }
  assert.ok(supportsCompression({ profiles }, candidate))
  assert.ok(!supportsCompression(null, candidate))
  const job = { ...candidate, id: 'video-1', sizeBytes: '10', leaseToken: 'a'.repeat(43) }
  assert.equal(claimFrom({ job })?.profileId, 'efficient')
  assert.throws(() => claimFrom({ job: { ...job, profileId: 'invalid value' } }))
})
