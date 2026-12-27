import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const url = process.env.COMPRESSION_TEST_DATABASE_URL

type ProcessingJobClaim = {
  id: string
  task: string
  leaseToken: string
  params: Record<string, unknown>
  inputBytes: string
}

type RequestOptions = {
  method?: string
  token?: string
  lease?: string
  body?: unknown
  raw?: Buffer
}

test('processing HTTP: external workers, routing, leases, output handoff, cancellation and revoke', {
  skip: !url && 'set COMPRESSION_TEST_DATABASE_URL to isolated migrated compression_verify',
  timeout: 90_000,
}, async t => {
  const db = new URL(url!)
  assert.equal(db.hostname, '127.0.0.1')
  assert.equal(db.pathname, '/compression_verify')
  const root = await mkdtemp(join(tmpdir(), 'processing-integration-'))
  await chmod(root, 0o700)
  await mkdir(join(root, 'inputs'), { mode: 0o700 })
  await mkdir(join(root, 'outputs'), { mode: 0o700 })
  const compressionToken = randomBytes(32).toString('hex')
  const mediaToken = randomBytes(32).toString('hex')
  Object.assign(process.env, {
    DATABASE_URL: db.href,
    FRONTEND_URL: 'http://localhost',
    JWT_ACCESS_SECRET: randomUUID(),
    TOKEN_ENCRYPTION_KEY: randomUUID(),
    MEDIA_WORKER_TOKEN: mediaToken,
    COMPRESSION_WORKER_TOKEN: compressionToken,
    AI_ENABLED: 'false',
    RENDITION_ROOT: root,
  })
  const { prisma } = await import('../src/config/prisma.js')
  const { app } = await import('../src/app.js')
  const { signAccessToken } = await import('../src/utils/jwt.js')
  const { dispatch } = await import('../src/modules/workers/dispatch.js')
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const userId = randomUUID()
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
    })
    await prisma.processingJob.deleteMany({ where: { userId } })
    await prisma.workerPolicy.deleteMany({ where: { userId } })
    await prisma.registeredWorker.deleteMany({ where: { userId } })
    await prisma.userSession.deleteMany({ where: { userId } })
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
    await rm(root, { recursive: true, force: true })
  })
  assert.equal(await prisma.user.count(), 0, 'requires an empty test database')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const user = await prisma.user.create({
    data: {
      id: userId,
      name: 'Processing owner',
      role: 'admin',
      email: 'processing-owner@example.invalid',
      passwordHash: 'unused',
    },
  })
  const session = await prisma.userSession.create({
    data: { userId, refreshTokenHash: 'unused', expiresAt: new Date(Date.now() + 180_000) },
  })
  const ownerToken = signAccessToken({ sub: user.id, sid: session.id })
  const tasks = ['image.rendition', 'video.rendition', 'video.frame'] as const

  function request(path: string, options: RequestOptions = {}): Promise<Response> {
    const headers: Record<string, string> = {}
    if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`
    if (options.lease !== undefined) headers['X-Worker-Lease'] = options.lease
    let payload: string | Uint8Array<ArrayBuffer> | undefined
    if (options.raw !== undefined) {
      headers['Content-Type'] = 'application/octet-stream'
      payload = new Uint8Array(options.raw)
    } else if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(options.body)
    }
    return fetch(base + path, {
      method: options.method ?? (payload === undefined ? 'GET' : 'POST'),
      headers,
      ...(payload === undefined ? {} : { body: payload }),
    })
  }

  const json = async (input: Response | Promise<Response>) => {
    const response = await input
    const text = await response.text()
    assert.ok(response.ok, `Unexpected HTTP status ${response.status}`)
    return JSON.parse(text)
  }

  async function expectError(input: Promise<Response>, status: number, code: string) {
    const response = await input
    assert.equal(response.status, status)
    const body = await response.json() as { code?: string }
    assert.equal(body.code, code)
  }

  async function missing(path: string) {
    await assert.rejects(stat(path), (error: NodeJS.ErrnoException) => {
      assert.equal(error.code, 'ENOENT')
      return true
    })
  }

  let inputSequence = 0
  async function stageInput(bytes: Buffer): Promise<string> {
    inputSequence += 1
    const path = join(root, 'inputs', `source-${inputSequence}`)
    await writeFile(path, bytes, { mode: 0o600 })
    return path
  }

  let outputSequence = 0
  function nextOutputDir(): string {
    outputSequence += 1
    return join(root, 'outputs', `output-${outputSequence}`)
  }

  const overview = () => json(request('/system/workers/processing', { token: ownerToken }))
  const setRouting = (routing: Record<string, unknown>) =>
    json(request('/system/workers/processing/routing', {
      method: 'PATCH',
      token: ownerToken,
      body: { routing },
    }))
  const heartbeat = (token: string, advertised: readonly string[], concurrency: number) =>
    request('/worker/v2/processing/heartbeat', {
      method: 'POST',
      token,
      body: { protocolVersion: 2, capabilities: { tasks: [...advertised], concurrency } },
    })
  const claim = (token: string) =>
    request('/worker/v2/processing/claim', { method: 'POST', token, body: {} })

  async function claimJob(token: string): Promise<ProcessingJobClaim> {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const body = await json(claim(token))
      if (body.job !== null && body.job !== undefined) return body.job as ProcessingJobClaim
      await delay(25)
    }
    throw new Error('Timed out waiting for processing claim')
  }

  async function waitForQueuedJob(task: string, excludeId?: string) {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const job = await prisma.processingJob.findFirst({
        where: {
          userId,
          task,
          status: 'queued',
          ...(excludeId === undefined ? {} : { id: { not: excludeId } }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      })
      if (job !== null) return job
      await delay(25)
    }
    throw new Error(`Timed out waiting for queued ${task}`)
  }

  // An empty policy defaults all non-AI processing tasks to the built-in worker.
  const initial = await overview()
  assert.deepEqual(initial.tasks, [...tasks])
  assert.deepEqual(initial.routing, {
    'image.rendition': { mode: 'builtin-only' },
    'video.rendition': { mode: 'builtin-only' },
    'video.frame': { mode: 'builtin-only' },
  })
  assert.deepEqual(initial.jobs, [])
  assert.deepEqual(
    initial.stats.map((row: { task: string; completed: number; failed: number }) => [
      row.task,
      row.completed,
      row.failed,
    ]),
    tasks.map(task => [task, 0, 0]),
  )
  assert.ok(initial.stats.every((row: { averageSeconds: unknown }) => row.averageSeconds === null))

  // Registration is admin-only, requires explicit trust and only accepts the three non-AI tasks.
  await expectError(request('/system/workers/processing', {
    method: 'POST',
    token: ownerToken,
    body: { name: 'Untrusted', tasks: ['image.rendition'], trusted: false },
  }), 400, 'VALIDATION_ERROR')
  await expectError(request('/system/workers/processing', {
    method: 'POST',
    token: ownerToken,
    body: { name: 'AI worker', tasks: ['ai.preview'], trusted: true },
  }), 400, 'VALIDATION_ERROR')
  const fullRegistration = await request('/system/workers/processing', {
    method: 'POST',
    token: ownerToken,
    body: { name: 'Full processing worker', tasks: [...tasks], trusted: true },
  })
  assert.equal(fullRegistration.status, 201)
  const fullToken = (await json(fullRegistration)).token as string
  assert.ok(typeof fullToken === 'string' && fullToken.length > 0)
  const limitedRegistration = await json(request('/system/workers/processing', {
    method: 'POST',
    token: ownerToken,
    body: { name: 'Image processing worker', tasks: ['image.rendition'], trusted: true },
  }))
  const limitedToken = limitedRegistration.token as string
  assert.ok(typeof limitedToken === 'string' && limitedToken.length > 0)
  assert.notEqual(fullToken, limitedToken)

  // Owner worker IDs come from the shared registry, which never exposes credentials.
  const registry = await json(request('/system/workers', { token: ownerToken }))
  const fullWorker = registry.workers.find((worker: { name: string }) => worker.name === 'Full processing worker')
  const limitedWorker = registry.workers.find((worker: { name: string }) => worker.name === 'Image processing worker')
  assert.ok(fullWorker && typeof fullWorker.id === 'string')
  assert.ok(limitedWorker && typeof limitedWorker.id === 'string')
  assert.deepEqual(fullWorker.processing.grants, [...tasks])
  assert.deepEqual(limitedWorker.processing.grants, ['image.rendition'])
  const registryText = JSON.stringify(registry)
  assert.equal(registryText.includes(fullToken), false)
  assert.equal(registryText.includes(limitedToken), false)

  // Worker credentials are separated from compression and bounded by advertised grants.
  const missingAuth = await request('/worker/v2/processing/heartbeat', {
    method: 'POST',
    body: { tasks: [...tasks], concurrency: 1 },
  })
  assert.equal(missingAuth.status, 401)
  assert.equal(missingAuth.headers.get('www-authenticate'), 'Bearer')
  assert.equal(missingAuth.headers.get('cache-control'), 'private, no-store')
  assert.equal(missingAuth.headers.get('x-content-type-options'), 'nosniff')
  assert.equal((await missingAuth.json()).code, 'PROCESSING_AUTH')
  await expectError(heartbeat(compressionToken, tasks, 1), 401, 'PROCESSING_AUTH')
  await expectError(heartbeat(fullToken, tasks, 0), 400, 'VALIDATION_ERROR')
  await expectError(heartbeat(fullToken, tasks, 9), 400, 'VALIDATION_ERROR')
  await expectError(heartbeat(limitedToken, ['image.rendition', 'video.rendition'], 1), 401, 'PROCESSING_AUTH')
  const crossMount = await request('/worker/v2/compression/heartbeat', {
    method: 'POST',
    token: fullToken,
    body: { tasks: ['image.compress'], capacity: 1 },
  })
  assert.equal(crossMount.status, 401)
  assert.equal((await crossMount.json()).code, 'COMPRESSION_AUTH')
  assert.deepEqual(await json(heartbeat(fullToken, tasks, 2)), {})
  assert.deepEqual(await json(heartbeat(limitedToken, ['image.rendition'], 1)), {})

  const onlineRegistry = await json(request('/system/workers', { token: ownerToken }))
  const onlineFull = onlineRegistry.workers.find((worker: { id: string }) => worker.id === fullWorker.id)
  const onlineLimited = onlineRegistry.workers.find((worker: { id: string }) => worker.id === limitedWorker.id)
  assert.equal(onlineFull.processing.online, true)
  assert.deepEqual(onlineFull.processing.advertisedTasks, [...tasks])
  assert.equal(onlineFull.processing.concurrency, 2)
  assert.equal(onlineLimited.processing.online, true)
  assert.deepEqual(onlineLimited.processing.advertisedTasks, ['image.rendition'])
  assert.equal(onlineLimited.processing.concurrency, 1)

  // Routing uses the compression mode set and validates specific worker grants.
  const initialRouting = await setRouting({
    'image.rendition': { mode: 'automatic' },
    'video.rendition': { mode: 'prefer-external' },
    'video.frame': { mode: 'builtin-only' },
  })
  assert.deepEqual(initialRouting.routing, {
    'image.rendition': { mode: 'automatic' },
    'video.rendition': { mode: 'prefer-external' },
    'video.frame': { mode: 'builtin-only' },
  })
  assert.deepEqual((await overview()).routing, initialRouting.routing)
  for (const mode of ['automatic', 'prefer-builtin', 'prefer-external', 'builtin-only', 'external-only']) {
    const saved = await setRouting({ 'video.frame': { mode } })
    assert.deepEqual(saved.routing['video.frame'], { mode })
    assert.deepEqual((await overview()).routing['video.frame'], { mode })
  }
  const specificRule = { mode: 'specific', workerId: fullWorker.id }
  const specificRouting = await setRouting({ 'video.frame': specificRule })
  assert.deepEqual(specificRouting.routing['video.frame'], specificRule)
  assert.deepEqual((await overview()).routing['video.frame'], specificRule)
  for (const invalid of [
    { 'video.frame': { mode: 'specific' } },
    { 'video.frame': { mode: 'specific', workerId: limitedWorker.id } },
    { 'video.frame': { mode: 'bogus' } },
    { 'image.compress': { mode: 'automatic' } },
  ]) {
    await expectError(request('/system/workers/processing/routing', {
      method: 'PATCH',
      token: ownerToken,
      body: { routing: invalid },
    }), 400, 'VALIDATION_ERROR')
  }

  // Only worker eligibility may implement a preference; producers retain the owner policy.
  const { processingRoute } = await import('../src/modules/workers/dispatch.js')
  await setRouting({ 'image.rendition': { mode: 'builtin-only' }, 'video.rendition': { mode: 'automatic' } })
  assert.deepEqual(await processingRoute({ userId, task: 'image.rendition' }), { mode: 'builtin-only' })
  assert.deepEqual(await processingRoute({ userId, task: 'video.rendition' }), { mode: 'automatic' })
  assert.deepEqual(await processingRoute({ userId, task: 'video.frame' }), specificRule)

  for (const mode of ['builtin-only', 'prefer-builtin', 'prefer-external', 'automatic', 'external-only']) {
    await setRouting({ 'image.rendition': { mode } })
    const input = await stageInput(Buffer.from(`queued-${mode}`))
    const abort = new AbortController()
    const pending = dispatch({ userId, task: 'image.rendition', signal: abort.signal,
      input, outputDir: nextOutputDir(), params: {} })
    const rejected = assert.rejects(pending)
    const job = await waitForQueuedJob('image.rendition')
    assert.equal(job.executionMode, mode)
    assert.ok(job.fallbackAt instanceof Date)
    if (mode.startsWith('prefer-')) assert.ok(job.fallbackAt.getTime() > job.createdAt.getTime())
    abort.abort()
    await rejected
  }

  // External output handoff: input, progress, flat output files and result handoff.
  await setRouting({ 'video.rendition': { mode: 'automatic' } })
  await json(heartbeat(fullToken, tasks, 2))
  const handoffInput = Buffer.from('video-source-bytes-0123456789')
  const handoffInputPath = await stageInput(handoffInput)
  const handoffOutputDir = nextOutputDir()
  const handoffResultPromise = dispatch({
    userId,
    task: 'video.rendition',
    signal: AbortSignal.timeout(15_000),
    input: handoffInputPath,
    outputDir: handoffOutputDir,
    params: { mimeType: 'video/mp4', storyboard: false },
    priority: 3,
    check: async () => true,
  })
  const handoffJob = await claimJob(fullToken)
  assert.equal(handoffJob.task, 'video.rendition')
  assert.deepEqual(handoffJob.params, { mimeType: 'video/mp4', storyboard: false })
  assert.equal(handoffJob.inputBytes, String(handoffInput.length))
  assert.ok(typeof handoffJob.leaseToken === 'string' && handoffJob.leaseToken.length > 0)
  const leasedRow = await prisma.processingJob.findUniqueOrThrow({ where: { id: handoffJob.id } })
  assert.equal(leasedRow.status, 'leased')
  assert.equal(leasedRow.workerId, fullWorker.id)
  assert.equal(leasedRow.attempt, 1)
  assert.equal(leasedRow.priority, 3)
  assert.notEqual(leasedRow.leaseHash, handoffJob.leaseToken)
  assert.equal(leasedRow.leaseHash?.length, 64)

  const wrongLease = randomUUID()
  const leasePaths: Array<[string, RequestOptions]> = [
    [`/worker/v2/processing/jobs/${handoffJob.id}/input`, { method: 'GET', token: fullToken, lease: wrongLease }],
    [`/worker/v2/processing/jobs/${handoffJob.id}/renew`, {
      method: 'POST', token: fullToken, lease: wrongLease, body: { progressPercent: 10 },
    }],
    [`/worker/v2/processing/jobs/${handoffJob.id}/output/poster.webp`, {
      method: 'PUT', token: fullToken, lease: wrongLease, raw: Buffer.from('wrong'),
    }],
    [`/worker/v2/processing/jobs/${handoffJob.id}/complete`, {
      method: 'POST', token: fullToken, lease: wrongLease, body: { result: { state: 'ready' } },
    }],
    [`/worker/v2/processing/jobs/${handoffJob.id}/fail`, {
      method: 'POST', token: fullToken, lease: wrongLease, body: {},
    }],
  ]
  for (const [path, options] of leasePaths) {
    const response = await request(path, options)
    assert.equal(response.status, 409)
    assert.equal((await response.json() as { code?: string }).code, 'LEASE_STALE')
  }
  const otherWorkerLease = await request(`/worker/v2/processing/jobs/${handoffJob.id}/input`, {
    token: limitedToken,
    lease: handoffJob.leaseToken,
  })
  assert.equal(otherWorkerLease.status, 409)
  assert.equal((await otherWorkerLease.json()).code, 'LEASE_STALE')
  const invalidToken = await request(`/worker/v2/processing/jobs/${handoffJob.id}/input`, {
    token: 'not-a-processing-worker-token',
    lease: handoffJob.leaseToken,
  })
  assert.equal(invalidToken.status, 401)
  assert.equal((await invalidToken.json()).code, 'PROCESSING_AUTH')
  assert.equal(invalidToken.headers.get('www-authenticate'), 'Bearer')

  const inputResponse = await request(`/worker/v2/processing/jobs/${handoffJob.id}/input`, {
    token: fullToken,
    lease: handoffJob.leaseToken,
  })
  assert.equal(inputResponse.status, 200)
  assert.equal(inputResponse.headers.get('content-type'), 'application/octet-stream')
  assert.equal(inputResponse.headers.get('content-length'), String(handoffInput.length))
  assert.equal(inputResponse.headers.get('cache-control'), 'private, no-store')
  assert.equal(inputResponse.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(Buffer.from(await inputResponse.arrayBuffer()), handoffInput)

  const invalidOutputName = await request(`/worker/v2/processing/jobs/${handoffJob.id}/output/.hidden`, {
    method: 'PUT',
    token: fullToken,
    lease: handoffJob.leaseToken,
    raw: Buffer.from('invalid'),
  })
  assert.equal(invalidOutputName.status, 400)
  assert.equal((await invalidOutputName.json()).code, 'VALIDATION_ERROR')
  const posterBytes = Buffer.from('RIFF....WEBP-poster-bytes')
  const outputUpload = await request(`/worker/v2/processing/jobs/${handoffJob.id}/output/poster.webp`, {
    method: 'PUT',
    token: fullToken,
    lease: handoffJob.leaseToken,
    raw: posterBytes,
  })
  assert.equal(outputUpload.status, 200)
  assert.deepEqual(await outputUpload.json(), {})

  const renew = await request(`/worker/v2/processing/jobs/${handoffJob.id}/renew`, {
    method: 'POST',
    token: fullToken,
    lease: handoffJob.leaseToken,
    body: { progressPercent: 40, etaSeconds: 120 },
  })
  assert.equal(renew.status, 200)
  assert.deepEqual(await renew.json(), {})
  const progressJob = (await overview()).jobs.find((job: { id: string }) => job.id === handoffJob.id)
  assert.ok(progressJob)
  assert.equal(progressJob.status, 'leased')
  assert.equal(progressJob.workerId, fullWorker.id)
  assert.equal(progressJob.progressPercent, 40)
  assert.ok(progressJob.etaSeconds > 0 && progressJob.etaSeconds <= 120)
  assert.ok(progressJob.startedAt !== null && progressJob.completedAt === null)

  const handoffResult = { state: 'ready', poster: 'poster.webp' }
  const complete = await request(`/worker/v2/processing/jobs/${handoffJob.id}/complete`, {
    method: 'POST',
    token: fullToken,
    lease: handoffJob.leaseToken,
    body: { result: handoffResult },
  })
  assert.equal(complete.status, 200)
  assert.deepEqual(await complete.json(), {})
  const replayRenew = await request(`/worker/v2/processing/jobs/${handoffJob.id}/renew`, {
    method: 'POST',
    token: fullToken,
    lease: handoffJob.leaseToken,
    body: { progressPercent: 50 },
  })
  assert.equal(replayRenew.status, 409)
  assert.equal((await replayRenew.json()).code, 'LEASE_STALE')
  const replayComplete = await request(`/worker/v2/processing/jobs/${handoffJob.id}/complete`, {
    method: 'POST',
    token: fullToken,
    lease: handoffJob.leaseToken,
    body: { result: handoffResult },
  })
  assert.equal(replayComplete.status, 409)
  assert.equal((await replayComplete.json()).code, 'LEASE_STALE')

  assert.deepEqual(await handoffResultPromise, handoffResult)
  const completedRow = await prisma.processingJob.findUniqueOrThrow({ where: { id: handoffJob.id } })
  assert.equal(completedRow.status, 'completed')
  assert.equal(completedRow.workerId, fullWorker.id)
  assert.equal(completedRow.errorCode, null)
  assert.equal(completedRow.leaseHash, null)
  assert.equal(completedRow.leaseExpiresAt, null)
  assert.ok(completedRow.startedAt && completedRow.completedAt && completedRow.completedAt >= completedRow.startedAt)
  assert.deepEqual(completedRow.params, {})
  assert.equal(completedRow.result, null)
  const outputEntries = await readdir(handoffOutputDir, { withFileTypes: true })
  assert.deepEqual(
    outputEntries.map(entry => [entry.name, entry.isFile()]),
    [['poster.webp', true]],
  )
  assert.deepEqual(await readFile(join(handoffOutputDir, 'poster.webp')), posterBytes)
  assert.equal((await stat(handoffOutputDir)).mode & 0o777, 0o700)
  assert.equal((await stat(join(handoffOutputDir, 'poster.webp'))).mode & 0o777, 0o600)
  await missing(join(root, 'processing-v2', handoffJob.id))

  // Grant isolation plus fail/retry: a worker without the video.frame grant cannot claim it.
  await setRouting({ 'video.frame': { mode: 'external-only' } })
  await json(heartbeat(fullToken, tasks, 2))
  await json(heartbeat(limitedToken, ['image.rendition'], 1))
  const frameInput = Buffer.from('frame-input-bytes')
  const frameInputPath = await stageInput(frameInput)
  const frameOutputDir = nextOutputDir()
  const frameResultPromise = dispatch({
    userId,
    task: 'video.frame',
    signal: AbortSignal.timeout(15_000),
    input: frameInputPath,
    outputDir: frameOutputDir,
    params: { mimeType: 'video/mp4', timestampMs: 500 },
  })
  const firstFrameRow = await waitForQueuedJob('video.frame')
  const deniedClaim = await json(claim(limitedToken))
  assert.equal(deniedClaim.job, null)
  const firstFrameJob = await claimJob(fullToken)
  assert.equal(firstFrameJob.id, firstFrameRow.id)
  assert.equal(firstFrameJob.task, 'video.frame')
  assert.equal(firstFrameJob.inputBytes, String(frameInput.length))
  const fail = await request(`/worker/v2/processing/jobs/${firstFrameJob.id}/retry`, {
    method: 'POST',
    token: fullToken,
    lease: firstFrameJob.leaseToken,
    body: {},
  })
  assert.equal(fail.status, 200)
  assert.deepEqual(await fail.json(), {})
  const failedRow = await prisma.processingJob.findUniqueOrThrow({ where: { id: firstFrameJob.id } })
  assert.equal(failedRow.status, 'failed')
  assert.equal(failedRow.errorCode, 'WORKER_FAILED')
  assert.ok(failedRow.completedAt !== null)
  assert.equal(failedRow.leaseHash, null)

  const secondFrameRow = await waitForQueuedJob('video.frame', firstFrameJob.id)
  assert.notEqual(secondFrameRow.id, firstFrameJob.id)
  assert.equal(secondFrameRow.attempt, 1, 'retry inherits the previous claim count before it is leased')
  const secondFrameJob = await claimJob(fullToken)
  assert.equal((await prisma.processingJob.findUniqueOrThrow({ where: { id: secondFrameJob.id } })).attempt, 2)
  assert.equal(secondFrameJob.id, secondFrameRow.id)
  const originalFrameResult = { state: 'original' }
  const completeFrame = await request(`/worker/v2/processing/jobs/${secondFrameJob.id}/complete`, {
    method: 'POST',
    token: fullToken,
    lease: secondFrameJob.leaseToken,
    body: { result: originalFrameResult },
  })
  assert.equal(completeFrame.status, 200)
  assert.deepEqual(await completeFrame.json(), {})
  assert.deepEqual(await frameResultPromise, originalFrameResult)
  assert.deepEqual(await readdir(frameOutputDir), [])
  assert.equal((await stat(frameOutputDir)).mode & 0o777, 0o700)
  await missing(join(root, 'processing-v2', firstFrameJob.id))
  await missing(join(root, 'processing-v2', secondFrameJob.id))

  // Cancellation aborts the waiting dispatch, cancels the lease and removes the workspace.
  await setRouting({ 'image.rendition': { mode: 'specific', workerId: fullWorker.id } })
  await json(heartbeat(fullToken, tasks, 2))
  await json(heartbeat(limitedToken, ['image.rendition'], 1))
  const cancelInput = Buffer.from('cancel-image-source')
  const cancelInputPath = await stageInput(cancelInput)
  const cancelOutputDir = nextOutputDir()
  const cancelController = new AbortController()
  const cancelPromise = dispatch({
    userId,
    task: 'image.rendition',
    signal: AbortSignal.any([cancelController.signal, AbortSignal.timeout(15_000)]),
    input: cancelInputPath,
    outputDir: cancelOutputDir,
    params: { mimeType: 'image/png' },
    priority: 4,
  })
  const cancelQueued = await waitForQueuedJob('image.rendition')
  assert.equal(cancelQueued.targetWorkerId, fullWorker.id)
  const cancelWorkspace = join(root, 'processing-v2', cancelQueued.id)
  assert.equal((await stat(cancelWorkspace)).mode & 0o777, 0o700)
  assert.deepEqual(await readFile(join(cancelWorkspace, 'input')), cancelInput)
  assert.equal((await stat(join(cancelWorkspace, 'input'))).mode & 0o777, 0o600)
  const nonTargetClaim = await json(claim(limitedToken))
  assert.equal(nonTargetClaim.job, null)
  const cancelJob = await claimJob(fullToken)
  assert.equal(cancelJob.id, cancelQueued.id)
  const cancelInputResponse = await request(`/worker/v2/processing/jobs/${cancelJob.id}/input`, {
    token: fullToken,
    lease: cancelJob.leaseToken,
  })
  assert.equal(cancelInputResponse.status, 200)
  assert.deepEqual(Buffer.from(await cancelInputResponse.arrayBuffer()), cancelInput)
  cancelController.abort()
  await assert.rejects(cancelPromise)
  const cancelledRow = await prisma.processingJob.findUniqueOrThrow({ where: { id: cancelJob.id } })
  assert.equal(cancelledRow.status, 'cancelled')
  assert.equal(cancelledRow.errorCode, 'DISPATCH_ENDED')
  assert.equal(cancelledRow.leaseHash, null)
  assert.equal(cancelledRow.leaseExpiresAt, null)
  assert.ok(cancelledRow.completedAt !== null)
  assert.deepEqual(cancelledRow.params, {})
  assert.equal(cancelledRow.result, null)
  await missing(cancelWorkspace)
  await missing(cancelOutputDir)
  for (const [path, options] of [
    [`/worker/v2/processing/jobs/${cancelJob.id}/input`, { method: 'GET', token: fullToken, lease: cancelJob.leaseToken }],
    [`/worker/v2/processing/jobs/${cancelJob.id}/renew`, {
      method: 'POST', token: fullToken, lease: cancelJob.leaseToken, body: { progressPercent: 50 },
    }],
    [`/worker/v2/processing/jobs/${cancelJob.id}/complete`, {
      method: 'POST', token: fullToken, lease: cancelJob.leaseToken, body: { result: { state: 'original' } },
    }],
    [`/worker/v2/processing/jobs/${cancelJob.id}/fail`, {
      method: 'POST', token: fullToken, lease: cancelJob.leaseToken, body: {},
    }],
  ] as Array<[string, RequestOptions]>) {
    const response = await request(path, options)
    assert.equal(response.status, 409)
    assert.equal((await response.json() as { code?: string }).code, 'LEASE_STALE')
  }

  // Revoking a worker cancels its active job, rejects its token and exposes the revoked status.
  await setRouting({ 'video.frame': { mode: 'external-only' } })
  await json(heartbeat(fullToken, tasks, 2))
  const revokeInputPath = await stageInput(Buffer.from('revoke-video-source'))
  const revokeOutputDir = nextOutputDir()
  const revokePromise = dispatch({
    userId,
    task: 'video.frame',
    signal: AbortSignal.timeout(15_000),
    input: revokeInputPath,
    outputDir: revokeOutputDir,
    params: { mimeType: 'video/mp4', timestampMs: 900 },
  })
  const revokeQueued = await waitForQueuedJob('video.frame')
  const revokeJob = await claimJob(fullToken)
  assert.equal(revokeJob.id, revokeQueued.id)
  const revokeResponse = await request(`/system/workers/processing/${fullWorker.id}/revoke`, {
    method: 'POST',
    token: ownerToken,
    body: {},
  })
  assert.equal(revokeResponse.status, 204)
  assert.equal(await revokeResponse.text(), '')
  const revokedWorker = await prisma.registeredWorker.findUniqueOrThrow({ where: { id: fullWorker.id } })
  assert.equal(revokedWorker.status, 'revoked')
  assert.equal(revokedWorker.credentialHash, null)
  assert.equal(revokedWorker.processingHeartbeatAt, null)
  const revokedJobRow = await prisma.processingJob.findUniqueOrThrow({ where: { id: revokeJob.id } })
  assert.equal(revokedJobRow.status, 'cancelled')
  assert.equal(revokedJobRow.errorCode, 'WORKER_REVOKED')
  assert.equal(revokedJobRow.leaseHash, null)
  assert.equal(revokedJobRow.leaseExpiresAt, null)
  await assert.rejects(revokePromise, /Processing cancelled/)
  await missing(join(root, 'processing-v2', revokeJob.id))
  await missing(revokeOutputDir)

  const revokedHeartbeat = await heartbeat(fullToken, tasks, 2)
  assert.equal(revokedHeartbeat.status, 401)
  assert.equal(revokedHeartbeat.headers.get('www-authenticate'), 'Bearer')
  assert.equal((await revokedHeartbeat.json()).code, 'PROCESSING_AUTH')
  const revokedClaim = await claim(fullToken)
  assert.equal(revokedClaim.status, 401)
  assert.equal((await revokedClaim.json()).code, 'PROCESSING_AUTH')
  const revokedRenew = await request(`/worker/v2/processing/jobs/${revokeJob.id}/renew`, {
    method: 'POST',
    token: fullToken,
    lease: revokeJob.leaseToken,
    body: {},
  })
  assert.equal(revokedRenew.status, 401)
  assert.equal((await revokedRenew.json()).code, 'PROCESSING_AUTH')

  const revokedRegistry = await json(request('/system/workers', { token: ownerToken }))
  const registryWorker = revokedRegistry.workers.find((worker: { id: string }) => worker.id === fullWorker.id)
  assert.ok(registryWorker)
  assert.equal(registryWorker.status, 'revoked')
  assert.equal(registryWorker.processing.online, false)

  const finalOverview = await overview()
  assert.deepEqual(finalOverview.tasks, [...tasks])
  const stats = Object.fromEntries(
    finalOverview.stats.map((row: { task: string }) => [row.task, row]),
  )
  assert.equal(stats['video.rendition'].completed, 1)
  assert.equal(stats['video.rendition'].failed, 0)
  assert.equal(stats['video.frame'].completed, 1)
  assert.equal(stats['video.frame'].failed, 1)
  assert.equal(stats['image.rendition'].completed, 0)
  assert.equal(stats['image.rendition'].failed, 0)
})
