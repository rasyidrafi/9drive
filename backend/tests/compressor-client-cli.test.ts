import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import { loadConfiguration } from '../src/scripts/compression-worker.js'

const backendRoot = dirname(dirname(fileURLToPath(import.meta.url)))

async function temporary(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), '9drive-compressor-cli-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('loadConfiguration defaults image on, video off, honors env booleans and token sources', async t => {
  const dir = await temporary(t)
  const tokenFile = join(dir, 'token')
  await writeFile(tokenFile, 'file-token\n', { mode: 0o600 })

  assert.deepEqual(await loadConfiguration({
    COMPRESSION_API_URL: 'http://127.0.0.1:1234/compression-worker/v1',
    COMPRESSION_WORKER_TOKEN: 'env-token',
  } as NodeJS.ProcessEnv), {
    apiUrl: 'http://127.0.0.1:1234/compression-worker/v1',
    token: 'env-token',
    tasks: ['image.compress'],
  })

  assert.deepEqual(await loadConfiguration({
    COMPRESSION_WORKER_TOKEN_FILE: tokenFile,
    COMPRESSION_VIDEO_ENABLED: 'true',
  } as NodeJS.ProcessEnv), {
    apiUrl: 'http://backend:4000/compression-worker/v1',
    token: 'file-token',
    tasks: ['image.compress', 'video.compress'],
  })

  assert.deepEqual(await loadConfiguration({
    COMPRESSION_WORKER_TOKEN: 'direct',
    COMPRESSION_WORKER_TOKEN_FILE: tokenFile,
    COMPRESSION_IMAGE_ENABLED: 'false',
    COMPRESSION_VIDEO_ENABLED: 'true',
  } as NodeJS.ProcessEnv), {
    apiUrl: 'http://backend:4000/compression-worker/v1',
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

test('standalone CLI process reads the token file, advertises configured tasks and shuts down on SIGTERM', async t => {
  const dir = await temporary(t)
  const tokenFile = join(dir, 'token')
  await writeFile(tokenFile, 'cli-token\n', { mode: 0o600 })
  const heartbeats: unknown[] = []
  let resolveHeartbeat!: () => void
  const gotHeartbeat = new Promise<void>(resolve => { resolveHeartbeat = resolve })
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const path = (req.url ?? '').replace('/compression-worker/v1', '')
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
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/scripts/compression-worker.ts'], {
    cwd: backendRoot,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      COMPRESSION_API_URL: `http://127.0.0.1:${address.port}/compression-worker/v1`,
      COMPRESSION_WORKER_TOKEN_FILE: tokenFile,
      COMPRESSION_VIDEO_ENABLED: 'true',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })

  const heartbeat = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`CLI heartbeat timed out: ${stderr}`)), 8_000)
    gotHeartbeat.then(() => { clearTimeout(timer); resolve() }, reject)
  })
  await heartbeat
  assert.deepEqual(heartbeats[0], { tasks: ['image.compress', 'video.compress'], capacity: 1 })
  assert.equal(stderr, '')

  const exited = once(child, 'exit')
  child.kill('SIGTERM')
  const [code, signal] = await exited
  assert.equal(signal, null)
  assert.equal(code, 0, stderr)
})
