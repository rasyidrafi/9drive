import { afterAll, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { parsePreparedFrames, preparedInputCutoff, preparedVariant } from '../../src/modules/ai/prepared-input-policy.js'

const databaseUrl = process.env.AI_INPUT_TEST_DATABASE_URL
if (databaseUrl) {
  const url = new URL(databaseUrl)
  assert.equal(url.protocol, 'mysql:')
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/ai_input_test\w*$/)
  assert.equal(url.search, '')
  process.env.DATABASE_URL = databaseUrl
}
const dispatchId = randomUUID()
const digest = 'a'.repeat(64)
const frame = { key: `.9drive-private/processing/${dispatchId}/frame-0.webp/${digest}`, bytes: 42,
  digest, timestampMs: 0, mime: 'image/webp' as const }

test('only compatible sampling reuses a bundle; reject wrong receipts and non-UTC cutovers', () => {
  const compact = preparedVariant('image.classification')
  assert.equal(compact, preparedVariant('image.object_detection'))
  assert.notEqual(compact, preparedVariant('image.caption'))
  assert.notEqual(compact, preparedVariant('image.ocr'))
  assert.equal(preparedVariant('image.embedding'), undefined)
  assert.equal(preparedVariant('face.analysis'), undefined)
  assert.deepEqual(parsePreparedFrames({ value: [frame], processingJobId: dispatchId, variant: compact! }), [frame])
  assert.equal(parsePreparedFrames({ value: [frame], processingJobId: randomUUID(), variant: compact! }), null)
  assert.equal(parsePreparedFrames({ value: [frame, frame], processingJobId: dispatchId, variant: 'compact-first-v1' }), null)
  assert.equal(preparedInputCutoff(''), undefined)
  assert.equal(preparedInputCutoff('2027-01-01T08:00:00Z')?.toISOString(), '2027-01-01T08:00:00.000Z')
  assert.throws(() => preparedInputCutoff('2027-01-01'))
})

afterAll(async () => {
  if (databaseUrl) await (await import('../../src/config/prisma.js')).prisma.$disconnect()
})

test.skipIf(!databaseUrl)('durable preparation coalesces compatible jobs, fences stale dispatches and gates inference attempts', async () => {
  const { prisma } = await import('../../src/config/prisma.js')
  const { attachUploadPreparations } = await import('../../src/modules/ai/prepared-input-admission.js')
  const { acquireClaim } = await import('../../src/modules/ai/job-claim.js')
  const store = await import('../../src/modules/ai/prepared-input-store.js')
  const originalCutover = process.env.AI_PREPARED_PREVIEWS_AFTER
  const before = new Date(Date.now() - 120_000)
  process.env.AI_PREPARED_PREVIEWS_AFTER = before.toISOString()
  const user = await prisma.user.create({ data: { name: 'Test', email: `${randomUUID()}@test.invalid`, passwordHash: 'unused', role: 'admin' } })
  onTestFinished(async () => {
    if (originalCutover === undefined) delete process.env.AI_PREPARED_PREVIEWS_AFTER
    else process.env.AI_PREPARED_PREVIEWS_AFTER = originalCutover
    await prisma.user.delete({ where: { id: user.id } })
  })
  const userId = user.id
  const account = await prisma.connectedAccount.create({ data: { userId, provider: 's3', providerAccountId: randomUUID(), email: user.email, scopes: [] } })
  const fileFor = (uploadedAt: Date) => prisma.file.create({ data: { userId, connectedAccountId: account.id, uploadedAt,
    provider: 's3', providerFileId: randomUUID(), name: 'fixture.webp', mimeType: 'image/webp', sizeBytes: 100n } })
  const [oldFile, file] = await Promise.all([fileFor(new Date(before.getTime() - 1000)), fileFor(new Date())])
  const tasks = ['image.classification', 'image.object_detection']
  const jobs: Prisma.AiJobCreateManyInput[] = tasks.map(task => ({ userId, task, fileId: file.id, profileId: null,
    modelId: '', modelRevision: '', automatic: true }))
  const old: Prisma.AiJobCreateManyInput = { ...jobs[0], fileId: oldFile.id }
  await prisma.$transaction(async tx => {
    await attachUploadPreparations(tx, { userId, jobs: [...jobs, old] })
    await tx.aiJob.createMany({ data: [...jobs, old] })
  })
  const id = jobs[0].inputPreparationId
  assert.ok(id)
  assert.equal(jobs[1].inputPreparationId, id)
  assert.equal(old.inputPreparationId, undefined)
  const worker = await prisma.registeredWorker.create({ data: { userId, name: 'AI test', status: 'active', maxConcurrency: 4,
    grants: tasks.map(task => ({ task, modelId: 'test-model', modelRevision: 'v1' })) } })
  const claim = () => prisma.$transaction(tx => acquireClaim(tx, { worker, now: new Date(), signal: new AbortController().signal }))
  const legacy = await prisma.aiJob.findFirstOrThrow({ where: { fileId: oldFile.id, userId } })
  assert.equal((await claim())?.id, legacy.id)
  assert.equal(await claim(), null)
  const first = await store.reservePreparation()
  assert.ok(first)
  assert.equal(first.id, id)
  assert.equal(await store.reservePreparation(), null)
  assert.equal(await store.recordPreparationDispatch(first, randomUUID()), true)
  await prisma.aiInputPreparation.update({ where: { id }, data: { availableAt: before } })
  const recovered = await store.reservePreparation()
  assert.ok(recovered)
  assert.equal(recovered.id, id)
  assert.equal(recovered.attempt, 2)
  assert.equal(await store.recordPreparationDispatch(first, dispatchId), false)
  assert.equal(await store.recordPreparationDispatch(recovered, dispatchId), true)
  assert.equal(await store.publishPreparation(first, { id: dispatchId, sourceProof: digest, frames: [frame] }), false)
  assert.equal(await claim(), null)
  await prisma.aiJob.updateMany({ where: { inputPreparationId: id }, data: { automaticRevoked: true } })
  assert.equal(await store.preparationWanted(recovered), false)
  assert.equal(await store.publishPreparation(recovered, { id: dispatchId, sourceProof: digest, frames: [frame] }), false)
  await prisma.aiJob.updateMany({ where: { inputPreparationId: id }, data: { automaticRevoked: false } })
  assert.equal(await store.publishPreparation(recovered, { id: dispatchId, sourceProof: digest, frames: [frame] }), true)
  assert.deepEqual((await store.loadPreparedInput({ ...recovered, task: 'image.object_detection' }))?.frames, [frame])
  assert.equal(await store.loadPreparedInput({ ...recovered, task: 'image.ocr' }), null)
  assert.equal(await store.loadPreparedInput({ ...recovered, userId: randomUUID(), task: 'image.classification' }), null)
  assert.equal((await claim())?.attempt, 1)
  await store.invalidatePreparedInput({ ...recovered, processingJobId: dispatchId })
  assert.equal(await claim(), null)
  const final = await store.reservePreparation()
  assert.ok(final)
  await store.retryPreparation(final)
  await prisma.aiInputPreparation.update({ where: { id }, data: { availableAt: before } })
  assert.equal(await store.reservePreparation(), null)
  const failed = await prisma.aiJob.findFirstOrThrow({ where: { inputPreparationId: id, status: 'failed' } })
  assert.equal(failed.attempt, 0)
  assert.equal(failed.errorCode, 'AI_PREPARATION_FAILED')

  const uploads = await Promise.all(Array.from({ length: 9 }, () => fileFor(new Date())))
  const buffered: Prisma.AiJobCreateManyInput[] = uploads.map(upload => ({ ...jobs[0], fileId: upload.id,
    inputPreparationId: null, sourceVersion: null }))
  await prisma.$transaction(async tx => {
    await attachUploadPreparations(tx, { userId, jobs: buffered })
    await tx.aiJob.createMany({ data: buffered })
  })
  const ready = buffered.slice(0, 8).flatMap(job => job.inputPreparationId ?? [])
  await prisma.aiInputPreparation.updateMany({ where: { id: { in: ready } }, data: { status: 'ready' } })
  assert.equal(await store.reservePreparation(), null, 'offline classification cannot fill the buffer')
  const ninth = buffered[8]
  await prisma.aiJob.create({ data: { ...ninth, task: 'image.object_detection' } })
  assert.equal((await store.reservePreparation())?.id, ninth.inputPreparationId,
    'the shared bundle can still stage for object detection')
})
