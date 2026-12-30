import { directArtifactFixture, readDirectArtifact } from '../direct-artifact-fixture.js'
import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'
import { z } from 'zod'

const url = process.env.COMPRESSION_TEST_DATABASE_URL
const tasks = ['image.rendition', 'video.rendition', 'video.frame', 'ai.preview', 'people.thumbnail', 'people.grouping'] as const
const enrollmentResponse = z.object({ token: z.string() })

test.skipIf(!url)('trusted processing platform: six engines with direct HTTPS objects and metadata-only leases', async () => {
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
  const store = await directArtifactFixture()
  onTestFinished(() => store.close())
  const seed = await store.seed(userId)
  const image = await seed('image.png', await sharp({ create: { width: 2200, height: 1600, channels: 3, background: '#226688' } }).png().toBuffer(), 'image/png')
  const movie = await seed('movie.mp4', execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    'testsrc2=size=320x180:rate=10:duration=1', '-c:v', 'mpeg4', '-threads:v', '1', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1']), 'video/mp4')
  const { sourceVersion } = await import('../../src/modules/media/version.js')
  const { readReceipt } = await import('../../src/modules/renditions/remote-artifacts.js')
  const { createVisualFrames } = await import('../../src/modules/ai/still-preview.js')
  const { webpReceipt } = await import('../../src/modules/ai/still-preview-remote.js')
  const { signArtifactGet } = await import('../../src/modules/s3/direct-artifact.js')
  const source = (file: typeof image) => ({ id: file.id, size: Number(file.sizeBytes), version: sourceVersion(file) })
  const target = randomUUID()
  const scope = { ...groupingContract(faceProfileId), snapshot: randomUUID() }
  const grouping = { scope, book: { people: { [target]: { id: target, hidden: false } }, faces: {} },
    input: { target, vectors: [], active: [], complete: false } }
  async function processOne<T>(task: typeof tasks[number], pending: Promise<T>, client = worker) {
    void pending.catch(() => undefined)
    const earlyFailure = pending.then(() => { throw new Error('Unexpected premature completion') })
    void earlyFailure.catch(() => undefined)
    let job = null
    for (let i = 0; i < 90 && !job; i++) {
      await Promise.race([delay(50, undefined, { signal }), earlyFailure])
      job = await client.claim(signal)
    }
    assert.ok(job && job.task === task, 'claim ' + task)
    await processProcessingJob(client, { job, signal, options: { capabilities, acquireSlot: async () => async () => {} } })
    const saved = await prisma.processingJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.equal(saved.status, 'completed', 'engine ' + task + ', ' + (saved.errorCode ?? 'unknown'))
    const result = await pending
    assert.deepEqual(await readdir(join(root, 'processing-v2')), [])
    return result
  }
  await worker.heartbeat([...tasks], { signal, concurrency: 1, capabilities })
  for (const [task, file, artifact] of [
    ['image.rendition', image, 'preview.webp'], ['video.rendition', movie, 'master.m3u8'], ['video.frame', movie, 'poster.webp'],
  ] as const) {
    const outputDir = join(root, task)
    const params = { mimeType: file.mimeType, ...(task === 'video.frame' && { timestampMs: 500 }) }
    await processOne(task, dispatch({ task, userId, params, outputDir, sourceRef: source(file), signal }))
    const names = await readdir(outputDir)
    assert.ok(names.includes(artifact), task)
    for (const name of names) {
      const proof = await readReceipt(outputDir, { name, maxBytes: 64 * 1024 * 1024 })
      assert.ok(proof.key.startsWith('.9drive-private/processing/'))
      const data = await readDirectArtifact(await signArtifactGet(file, proof), proof)
      if (name.endsWith('.webp')) assert.equal((await sharp(data).metadata()).format, 'webp')
      if (name.endsWith('.m3u8')) assert.ok(data.toString().startsWith('#EXTM3U'))
    }
  }
  const authorize = async () => true
  const [frame] = await processOne('ai.preview', createVisualFrames({ file: image, task: 'image.ocr', edge: 1536, signal, authorize }))
  assert.ok(frame && frame.mime === 'image/webp')
  const { key, digest, mime, bytes } = frame
  const preview = { key, digest, mime, bytes }
  const photo = await readDirectArtifact(await signArtifactGet(image, preview), preview)
  assert.equal((await sharp(photo).metadata()).width, 1536)
  const sourceReads = store.operations.filter(op => op.method === 'GET' && op.key === image.providerFileId).length
  const crop = await processOne('people.thumbnail', dispatch({ task: 'people.thumbnail', userId, signal,
    check: authorize, sourceRef: { ...source(image), size: bytes, preview },
    params: { box: [0, 0, 0.5, 0.5], digest, mimeType: mime },
    readReceipts: async context => ({ crop: await webpReceipt(context, { name: 'thumbnail.webp', maxBytes: 262144 }) }) }))
  const proof = crop.crop as typeof preview
  const thumb = await readDirectArtifact(await signArtifactGet(image, proof), proof)
  assert.ok((await sharp(thumb).metadata()).width! <= 256)
  assert.equal(store.operations.filter(op => op.method === 'GET' && op.key === image.providerFileId).length, sourceReads)
  const operations = store.operations.length
  assert.deepEqual(await processOne('people.grouping', dispatch({ task: 'people.grouping', userId, signal, params: { request: grouping } })),
    { scope, pairing: null })
  assert.equal(store.operations.length, operations)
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
  const task = 'image.rendition'
  const ownCaps = capabilityReport({ tasks: [task], concurrency: 1 })
  await personal.heartbeat([task], { signal, concurrency: 1, capabilities: ownCaps })
  const personalWorker = await prisma.registeredWorker.findFirstOrThrow({ where: { userId, name: 'Private renderer' } })
  const patch = async (rule: Record<string, string>) => fetch(api + '/routing', { method: 'PATCH', headers,
    body: JSON.stringify({ routing: { [task]: rule } }) })
  assert.equal((await patch({ mode: 'builtin-only' })).status, 400)
  assert.equal((await patch({ mode: 'specific', workerId: personalWorker.id })).status, 200)
  const outputDir = join(root, 'personal')
  const pending = dispatch({ task, userId, sourceRef: source(image), outputDir, params: { mimeType: 'image/png' }, signal })
  void pending.catch(() => undefined)
  for (let i = 0; i < 50 && !await prisma.processingJob.count({ where: { userId, status: 'queued', task } }); i++) {
    await delay(25, undefined, { signal })
  }
  assert.equal(await worker.claim(signal), null)
  await processOne(task, pending, personal)
  assert.ok((await readdir(outputDir)).includes('preview.webp'))
}, 90_000)

test.skipIf(!url)('large grouping metadata crosses a real HTTP lease without source or artifacts', async () => {
  const db = new URL(url!)
  assert.equal(db.hostname, '127.0.0.1')
  assert.ok(['/transfer_job_test', '/compression_verify'].includes(db.pathname))
  const root = await mkdtemp(join(tmpdir(), 'processing-grouping-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  Object.assign(process.env, { DATABASE_URL: db.href, FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: randomUUID(),
    TOKEN_ENCRYPTION_KEY: randomUUID(), AI_ENABLED: 'true', RENDITION_ROOT: root })
  const { prisma } = await import('../../src/config/prisma.js')
  const { app } = await import('../../src/app.js')
  const { signAccessToken } = await import('../../src/utils/jwt.js')
  const { dispatch } = await import('../../src/modules/workers/dispatch.js')
  const { ProcessingWorkerClient } = await import('../../src/modules/processing-worker/client.js')
  const { processProcessingJob } = await import('../../src/modules/processing-worker/runner.js')
  const { capabilityReport } = await import('../../src/modules/processing-worker/engines.js')
  const { loadProfileCatalog } = await import('../../src/modules/ai/profile-catalog.js')
  const { groupingContract } = await import('../../src/modules/ai/people-remote-contract.js')
  const { faceProfileId } = await import('./face-fixture.js')
  await loadProfileCatalog()
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const userId = randomUUID()
  onTestFinished(async () => {
    server.closeAllConnections(); server.close()
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const origin = `http://127.0.0.1:${addr.port}`
  await prisma.user.create({ data: { id: userId, name: 'Fixture', role: 'admin', email: `${userId}@example.invalid`, passwordHash: 'unused' } })
  const session = await prisma.userSession.create({ data: { userId, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() + 180_000) } })
  const owner = signAccessToken({ sub: userId, sid: session.id })
  const headers = { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json' }
  const api = `${origin}/system/workers/processing`
  const enrolled = await fetch(api, { method: 'POST', headers, body: JSON.stringify({ name: 'Grouping fixture', trusted: true, tasks: ['people.grouping'] }) })
  assert.equal(enrolled.status, 201)
  const { token } = enrollmentResponse.parse(await enrolled.json())
  const routed = await fetch(`${api}/routing`, { method: 'PATCH', headers, body: JSON.stringify({ routing: { 'people.grouping': { mode: 'external-only' } } }) })
  assert.ok(routed.ok)
  const signal = AbortSignal.timeout(60_000)
  const worker = new ProcessingWorkerClient(`${origin}/worker/v2/processing`, token)
  await worker.heartbeat(['people.grouping'], { signal, concurrency: 1, capabilities: capabilityReport({ tasks: ['people.grouping'], concurrency: 1 }) })
  const target = randomUUID()
  const scope = { ...groupingContract(faceProfileId), snapshot: randomUUID() }
  const faces = Object.fromEntries(Array.from({ length: 600 }, (_, index) => {
    const id = `face-${index}`
    return [id, { id, fileId: `file-${index}`, resultId: `result-${index}`, slot: 0, space: faceProfileId,
      personId: target, confirmed: false, rejected: [], skipped: false }]
  }))
  const request = { scope, book: { people: { [target]: { id: target, hidden: false } }, faces },
    input: { target, vectors: [], active: [], complete: false } }
  assert.ok(Buffer.byteLength(JSON.stringify(request)) > 65_536)
  const submitted = dispatch({ userId, task: 'people.grouping', params: { request }, signal })
  void submitted.catch(() => undefined)
  let job = await worker.claim(signal)
  for (let i = 0; i < 60 && !job; i++) { await delay(50, undefined, { signal }); job = await worker.claim(signal) }
  assert.ok(job)
  assert.equal(job.task, 'people.grouping')
  assert.deepEqual(job.params.request, request)
  await processProcessingJob(worker, { job, signal, options: { acquireSlot: async () => async () => {} } })
  assert.deepEqual(await submitted, { scope, pairing: null })
  assert.deepEqual(await readdir(join(root, 'processing-v2')), [])
})
