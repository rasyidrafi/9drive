import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'
import { z } from 'zod'

const url = process.env.COMPRESSION_TEST_DATABASE_URL
const tasks = ['image.rendition', 'video.rendition', 'video.frame', 'ai.preview', 'people.thumbnail', 'people.grouping'] as const
const enrollmentResponse = z.object({ token: z.string() })

test.skipIf(!url)('trusted processing platform: six engines through real HTTP leases and a shared private workspace', async () => {
  const db = new URL(url!)
  assert.equal(db.hostname, '127.0.0.1')
  assert.equal(db.pathname, '/compression_verify')
  const root = await mkdtemp(join(tmpdir(), 'processing-platform-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  Object.assign(process.env, { DATABASE_URL: db.href, FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: randomUUID(),
    TOKEN_ENCRYPTION_KEY: randomUUID(), AI_ENABLED: 'true', RENDITION_ROOT: root })
  const { prisma } = await import('../../src/config/prisma.js')
  const { app } = await import('../../src/app.js')
  const { signAccessToken } = await import('../../src/utils/jwt.js')
  const { dispatch } = await import('../../src/modules/workers/dispatch.js')
  const { ProcessingWorkerClient } = await import('../../src/modules/processing-worker/client.js')
  const { processProcessingJob } = await import('../../src/modules/processing-worker/runner.js')
  const { loadProfileCatalog } = await import('../../src/modules/ai/profile-catalog.js')
  const { groupingContract } = await import('../../src/modules/ai/people-remote-contract.js')
  const { faceProfileId } = await import('./face-fixture.js')
  await loadProfileCatalog()
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const userId = randomUUID()
  const stop = new AbortController()
  onTestFinished(async () => {
    stop.abort()
    server.closeAllConnections()
    server.close()
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const origin = `http://127.0.0.1:${addr.port}`
  await prisma.user.create({ data: { id: userId, name: 'Fixture', role: 'admin', email: `${userId}@example.invalid`, passwordHash: 'unused' } })
  const session = await prisma.userSession.create({ data: { userId, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() + 180_000) } })
  const owner = signAccessToken({ sub: userId, sid: session.id })
  async function admin(path: string, method: string, body?: unknown) {
    const response = await fetch(`${origin}/system/workers/processing${path}`, {
      method, headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.ok(response.ok, `${method} processing${path} failed: ${response.status}`)
    return await response.json()
  }
  const enrollment = enrollmentResponse.parse(await admin('', 'POST', { name: 'Local isolated worker', trusted: true, tasks }))
  const routing = Object.fromEntries(tasks.map(task => [task, { mode: 'external-only' }]))
  const [aiSaved] = await Promise.all([
    fetch(`${origin}/system/ai/routing`, { method: 'PATCH', headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ routing: { 'image.ocr': { mode: 'external-only' } } }) }),
    admin('/routing', 'PATCH', { routing }),
  ])
  assert.equal(aiSaved.status, 200)
  const policy = JSON.parse((await prisma.workerPolicy.findUniqueOrThrow({ where: { userId } })).routing)
  assert.deepEqual(policy['image.ocr'], { mode: 'external-only' })
  assert.deepEqual(policy['ai.preview'], { mode: 'external-only' })
  const { capabilityReport } = await import('../../src/modules/processing-worker/engines.js')
  const capabilities = capabilityReport({ tasks, concurrency: 1 })
  const worker = new ProcessingWorkerClient(`${origin}/worker/v2/processing`, enrollment.token)
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(75_000)])
  const image = join(root, 'image.png')
  await sharp({ create: { width: 2200, height: 1600, channels: 3, background: '#226688' } }).png().toFile(image)
  const movie = join(root, 'movie.mp4')
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=1', '-c:v', 'mpeg4', '-threads:v', '1', movie])
  const grouping = join(root, 'grouping.json')
  const target = randomUUID()
  const scope = { ...groupingContract(faceProfileId), snapshot: randomUUID() }
  await writeFile(grouping, JSON.stringify({ scope, book: { people: { [target]: { id: target, hidden: false } }, faces: {} },
    input: { target, vectors: [], active: [], complete: false } }))
  const cases = [
    { task: 'image.rendition', input: image, params: {}, artifact: 'preview.webp' },
    { task: 'video.rendition', input: movie, params: {}, artifact: 'master.m3u8' },
    { task: 'video.frame', input: movie, params: { mimeType: 'video/mp4', timestampMs: 500 }, artifact: 'poster.webp' },
    { task: 'ai.preview', input: image, params: { mediaTask: 'image.ocr', mimeType: 'image/png', edge: 1536, singleFrame: false } },
    { task: 'people.thumbnail', input: image, params: { box: [0, 0, 0.5, 0.5] }, artifact: 'thumbnail.webp' },
    { task: 'people.grouping', input: grouping, params: {}, artifact: 'proposal.json' },
  ]
  for (const item of cases) {
    await worker.heartbeat([...tasks], { signal, concurrency: 1, capabilities })
    const outputDir = join(root, item.task)
    const submitted = dispatch({ ...item, outputDir, signal, userId })
    void submitted.catch(() => undefined)
    let job = await worker.claim(signal)
    for (let i = 0; i < 40 && !job; i++) {
      await delay(50, undefined, { signal })
      job = await worker.claim(signal)
    }
    assert.ok(job && job.task === item.task, `claim ${item.task}`)
    await processProcessingJob(worker, { job, signal })
    const saved = await prisma.processingJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.equal(saved.status, 'completed', `engine: ${item.task}`)
    const result = await submitted
    assert.ok(result !== null)
    const names = await readdir(outputDir)
    assert.ok(names.length && (!item.artifact || names.includes(item.artifact)), `artifacts: ${item.task}`)
    if (item.artifact?.endsWith('.webp')) assert.equal((await sharp(join(outputDir, item.artifact)).metadata()).format, 'webp')
    if (item.task === 'people.grouping') assert.deepEqual(JSON.parse(await readFile(join(outputDir, 'proposal.json'), 'utf8')), { scope, pairing: null })
    assert.deepEqual(await readdir(join(root, 'processing-v2')), [])
  }
  const report = z.object({ jobs: z.array(z.record(z.string(), z.unknown())) }).parse(await admin('', 'GET'))
  assert.equal(report.jobs.length, tasks.length)
  assert.ok(report.jobs.every(job => !('result' in job) && !('params' in job) && !('leaseHash' in job)))

  // An ordinary owner can enroll a worker without access to the system settings.
  await prisma.user.update({ where: { id: userId }, data: { role: 'user' } })
  const headers = { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json' }
  const api = `${origin}/me/workers/processing`
  assert.equal((await fetch(`${origin}/system/workers`, { headers })).status, 403)
  const registered = await fetch(api, { method: 'POST', headers,
    body: JSON.stringify({ name: 'Private renderer', trusted: true, tasks: ['image.rendition'] }) })
  assert.equal(registered.status, 201)
  const personal = new ProcessingWorkerClient(`${origin}/worker/v2/processing`, enrollmentResponse.parse(await registered.json()).token)
  const builtinToken = randomUUID() + randomUUID()
  process.env.PROCESSING_WORKER_TOKEN = builtinToken
  onTestFinished(() => { delete process.env.PROCESSING_WORKER_TOKEN })
  const builtin = new ProcessingWorkerClient(`${origin}/worker/v2/processing`, builtinToken)
  const task = 'image.rendition'
  for (const client of [personal, builtin]) await client.heartbeat([task], { signal, concurrency: 1, capabilities })
  for (const mode of ['builtin-only', 'external-only', 'prefer-builtin', 'prefer-external', 'automatic']) {
    const response = await fetch(`${api}/routing`, { method: 'PATCH', headers,
      body: JSON.stringify({ routing: { [task]: { mode } } }) })
    assert.equal(response.status, 200)
    const outputDir = join(root, mode)
    const pending = dispatch({ task, userId, input: image, outputDir, params: { mimeType: 'image/png' }, signal })
    void pending.catch(() => undefined)
    let queued = null
    for (let i = 0; i < 40 && !queued; i++) {
      await delay(25, undefined, { signal })
      queued = await prisma.processingJob.findFirst({ where: { userId, status: 'queued', task } })
    }
    assert.ok(queued)
    const prefersLocal = mode.endsWith('builtin') || mode === 'builtin-only'
    const other = prefersLocal ? personal : builtin
    if (mode !== 'automatic') assert.equal(await other.claim(signal), null, mode)
    const preferred = prefersLocal ? builtin : personal
    const fallback = mode.startsWith('prefer-')
    if (fallback) await prisma.processingJob.update({ where: { id: queued.id }, data: { fallbackAt: new Date(0) } })
    const client = fallback ? other : preferred
    const job = await client.claim(signal)
    assert.ok(job && job.id === queued.id, mode)
    await processProcessingJob(client, { job, signal, options: { capabilities } })
    await pending
    assert.ok((await readdir(outputDir)).includes('preview.webp'))
  }
}, 90_000)
