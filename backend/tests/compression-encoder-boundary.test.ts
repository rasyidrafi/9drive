import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import { bestEffort } from '../src/modules/compressor/normalize.js'

const sourceRoot = resolve(__dirname, '../src')
const compressionRoot = join(sourceRoot, 'modules/compression')
const compressorRoot = join(sourceRoot, 'modules/compressor')
const allowedShared = new Set([
  'config/media.ts',
  'modules/media/video-rate.ts',
  'modules/workers/capacity.ts',
  'modules/workers/host-resources.ts',
  'modules/workers/host-budget.ts',
  'modules/workers/scratch-capacity.ts',
  'modules/workers/source-ticket.ts',
  'modules/compression/capabilities.ts',
  'modules/compression/failure-codes.ts',
  'modules/compression/heif.ts',
  'modules/compression/movie-source.ts',
  'modules/compression/policy.ts',
  'modules/compression/profile-id.ts',
  'modules/compression/raster-budget.ts',
  'modules/compression/raster-source.ts',
  'modules/compression/skip.ts',
  'modules/compression/validate.ts',
  'modules/compression/validate-audio.ts',
  'modules/compression/validate-image-gif.ts',
  'modules/compression/validate-image-decode.ts',
  'modules/compression/validate-io.ts',
  'modules/compression/validate-video-container.ts',
  'modules/compression/validate-video-process.ts',
  'modules/compression/video-policy.ts',
])

function shellLiteral(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const nested = await Promise.all(entries.map(async entry => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return await sourceFiles(path)
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : []
  }))
  return nested.flat()
}

function importsOf(source: string): string[] {
  return ts.preProcessFile(source, true, true).importedFiles.map(file => file.fileName)
}

function resolveLocalImport(from: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined
  const path = specifier.endsWith('.js') ? `${specifier.slice(0, -3)}.ts` : specifier
  const target = resolve(dirname(from), path)
  return target.startsWith(`${sourceRoot}${sep}`) ? target : undefined
}

async function localClosure(entry: string): Promise<Set<string>> {
  const seen = new Set<string>()
  const pending = [entry]
  while (pending.length > 0) {
    const current = pending.pop()
    assert.ok(current !== undefined)
    if (seen.has(current)) continue
    seen.add(current)
    const source = await readFile(current, 'utf8')
    for (const specifier of importsOf(source)) {
      const target = resolveLocalImport(current, specifier)
      if (target !== undefined && !seen.has(target)) pending.push(target)
    }
  }
  return seen
}

test('compression validators do not import compressor encoders', async () => {
  const validators = (await sourceFiles(compressionRoot))
    .filter(file => /^validate.*\.ts$/.test(basename(file)))
  assert.ok(validators.length > 0)
  for (const validator of validators) {
    for (const dependency of await localClosure(validator)) {
      assert.ok(
        dependency !== compressorRoot && !dependency.startsWith(`${compressorRoot}${sep}`),
        `${relative(sourceRoot, validator)} must not import ${relative(sourceRoot, dependency)}`,
      )
    }
  }
})

test('shared scratch admission depends only on worker configuration and Node builtins', async () => {
  const entry = join(sourceRoot, 'modules/workers/scratch-capacity.ts')
  const shared = await localClosure(entry)
  assert.deepEqual(shared, new Set([entry, join(sourceRoot, 'config/worker-scratch.ts')]))
  for (const file of shared) {
    for (const specifier of importsOf(await readFile(file, 'utf8'))) {
      assert.ok(specifier.startsWith('node:') || resolveLocalImport(file, specifier) !== undefined)
    }
  }
})

test('compressor modules do not import backend-only services', async () => {
  // WHY: Compressors may share media helpers and policy, but not API, database, auth or storage services.
  const files = await sourceFiles(compressorRoot)
  assert.ok(files.length > 0)
  for (const file of files) {
    const source = await readFile(file, 'utf8')
    for (const specifier of importsOf(source)) {
      if (specifier.startsWith('node:') || specifier === 'sharp') continue
      const target = resolveLocalImport(file, specifier)
      assert.ok(target !== undefined, `${relative(sourceRoot, file)} has unexpected dependency ${specifier}`)
      const resolved = relative(sourceRoot, target).split(sep).join('/')
      assert.ok(
        resolved.startsWith('modules/compressor/') || allowedShared.has(resolved),
        `${relative(sourceRoot, file)} imports backend-only module ${resolved}`,
      )
    }
  }
})

test('SVT-AV1 encoding invokes libsvtav1 preset 7 and suppresses startup banners', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'compression-svt-'))
  const bin = join(dir, 'bin')
  const argsLog = join(dir, 'ffmpeg-args')
  const envLog = join(dir, 'ffmpeg-env')
  const input = join(dir, 'input')
  const output = join(dir, 'output.webm')
  const originalPath = process.env.PATH
  await mkdir(bin, { recursive: true })
  onTestFinished(async () => {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    await rm(dir, { recursive: true, force: true })
  })

  const movieReport = JSON.stringify({
    streams: [{
      index: 0, codec_type: 'video', codec_name: 'h264', width: 160, height: 120,
      duration: '1', avg_frame_rate: '24/1', r_frame_rate: '24/1',
      nb_read_packets: '24', nb_read_frames: '24',
    }],
    format: { duration: '1' },
  })
  await writeFile(join(bin, 'ffprobe'), `#!/bin/sh
cat >/dev/null
printf '%s' ${shellLiteral(movieReport)}
`, { mode: 0o755 })
  await writeFile(join(bin, 'ffmpeg'), `#!/bin/sh
printf '%s\\n' "$@" > ${shellLiteral(argsLog)}
printf '%s' "\${SVT_LOG-}" > ${shellLiteral(envLog)}
cat >/dev/null
for last in "$@"; do :; done
printf '%s' 'fake-webm' > "$last"
`, { mode: 0o755 })
  await writeFile(input, Buffer.alloc(100, 0x41))
  process.env.PATH = `${bin}:${originalPath ?? '/usr/bin:/bin'}`

  const details: string[] = []
  const result = await bestEffort('video', { encoder: 'libsvtav1', preset: '7', crf: 37, threads: 2 })(input, {
    output,
    signal: AbortSignal.timeout(10_000),
    onSkip: detail => details.push(detail),
  })
  assert.deepEqual(result, { normalized: 'video/webm' }, details.join(','))
  const args = (await readFile(argsLog, 'utf8')).trim().split('\n')
  const valueAfter = (flag: string) => {
    const index = args.indexOf(flag)
    assert.ok(index >= 0 && index + 1 < args.length, `missing ${flag}: ${args.join(' ')}`)
    return args[index + 1]
  }
  assert.equal(valueAfter('-c:v'), 'libsvtav1')
  assert.equal(valueAfter('-preset'), '7')
  assert.equal(valueAfter('-svtav1-params'), 'lp=2')
  assert.equal(valueAfter('-crf'), '37')
  assert.equal(valueAfter('-threads:v'), '2')
  assert.equal(args.includes('libaom-av1'), false)
  assert.equal(await readFile(envLog, 'utf8'), '1')
})

test('built-in compression worker selects SVT-AV1 when configured', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'compression-worker-svt-'))
  const bin = join(dir, 'bin')
  const encodersLog = join(dir, 'encoders-args')
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, 'ffmpeg'), `#!/bin/sh
printf '%s\\n' "$@" > ${shellLiteral(encodersLog)}
printf '%s\\n' ' V..... libsvtav1 SVT-AV1 encoder' ' A..... libopus Opus encoder'
`, { mode: 0o755 })

  const heartbeats: unknown[] = []
  let resolveHeartbeat!: () => void
  const heartbeatSeen = new Promise<void>(resolveReady => { resolveHeartbeat = resolveReady })
  const server: Server = createServer(async (req, res) => {
    const path = (req.url ?? '').replace('/worker/v2/compression', '')
    if (req.headers.authorization !== 'Bearer svt-token') {
      res.writeHead(401).end()
      return
    }
    if (path === '/heartbeat') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      heartbeats.push(JSON.parse(Buffer.concat(chunks).toString()))
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
      resolveHeartbeat()
      return
    }
    if (path === '/claim') {
      for await (const chunk of req) void chunk
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ job: null }))
      return
    }
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')

  let child: ChildProcess | undefined
  onTestFinished(async () => {
    if (child !== undefined) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit')
        child.kill('SIGKILL')
        await exited.catch(() => undefined)
      }
    }
    server.closeAllConnections()
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    await rm(dir, { recursive: true, force: true })
  })

  const worker = spawn(process.execPath, ['src/scripts/compression-worker.ts'], {
    cwd: dirname(__dirname),
    env: {
      PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      HOME: process.env.HOME ?? tmpdir(),
      COMPRESSION_API_URL: `http://127.0.0.1:${address.port}/worker/v2/compression`,
      COMPRESSION_WORKER_TOKEN: 'svt-token',
      COMPRESSION_IMAGE_ENABLED: 'false',
      COMPRESSION_VIDEO_ENABLED: 'true',
      VIDEO_ENCODER: 'libsvtav1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  child = worker
  let stderr = ''
  worker.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })

  const initialized = new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`built-in worker did not heartbeat: ${stderr}`)),
      15_000,
    )
    heartbeatSeen.then(() => {
      clearTimeout(timer)
      resolveReady()
    })
    worker.once('exit', (code, signal) => {
      clearTimeout(timer)
      reject(new Error(`built-in worker exited before heartbeat (${String(code)}/${String(signal)}): ${stderr}`))
    })
  })
  await initialized
  const heartbeat = heartbeats[0] as { protocolVersion: number; capabilities: { tasks: string[]; concurrency: number; capabilities: { encoders: string[]; outputFormats: string[] } } }
  assert.equal(heartbeat.protocolVersion, 2)
  assert.deepEqual(heartbeat.capabilities.tasks, ['video.compress'])
  assert.equal(heartbeat.capabilities.concurrency, 1)
  assert.deepEqual(heartbeat.capabilities.capabilities.encoders, ['libsvtav1', 'libopus'])
  assert.deepEqual(heartbeat.capabilities.capabilities.outputFormats, ['video/webm'])
  assert.deepEqual((await readFile(encodersLog, 'utf8')).trim().split('\n'), ['-nostdin', '-hide_banner', '-encoders'])
  assert.equal(stderr, '')
})
