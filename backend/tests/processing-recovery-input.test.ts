import { test, spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import type { Server } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import type { Response } from 'express'
import type { ProcessingJob } from '@prisma/client'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = await import('../src/config/prisma.js')
const { sourceVersion } = await import('../src/modules/media/version.js')
const { recoveryObjectKey } = await import('../src/modules/recovery/direct-key.js')
const { encryptText } = await import('../src/utils/crypto.js')
const { prepareSource, processingSource, serveProviderInput, registerPreviewCheck, discardPreviewCheck } = await import('../src/modules/workers/processing-source.js')
const { processingDir } = await import('../src/modules/workers/processing-store.js')
const id = '00000000-0000-4000-8000-000000000001'
const digest = 'a'.repeat(64)
const modifiedAt = new Date('2024-06-01T12:00:00Z')
const file = () => ({ id: 'file', userId: 'owner', connectedAccountId: 'account', provider: 's3',
  providerFileId: 'original', mimeType: 'image/jpeg', sizeBytes: 3n, checksum: null, compressedVersion: null,
  contentSha256: 'c'.repeat(64), pendingSha256: null,
  status: 'active', deletedAt: null, connectedAccount: { id: 'account', userId: 'owner', status: 'connected', provider: 's3' } })

const artifactKey = 'b'.repeat(64)
const recoveryPin = `recovery:${artifactKey}:${digest}`

type FileFixture = ReturnType<typeof file>
type FixtureState = { current: FileFixture; restricted: boolean; etag: string; bytes: number; heads: number; modified: Date;
  recoveryRows: Array<Record<string, unknown>>; onHead?: () => void }

function recoveryRow(current: FileFixture, overrides: Record<string, unknown> = {}) {
  return { id: 'recovery-job', userId: current.userId, fileId: current.id, sourceVersion: sourceVersion(current as never),
    sourceSha256: current.contentSha256, policyVersion: 1, completedAt: new Date('2024-06-01T12:00:00Z'),
    status: 'READY', outcome: 'REPAIRED', artifactKey, outputDigest: digest, outputMime: current.mimeType,
    outputBytes: 42n, coverageSummary: null, ...overrides }
}

async function fixture(run: (state: FixtureState) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'processing-recovery-'))
  const oldRoot = process.env.RENDITION_ROOT, oldEnforce = process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  const oldDelivery = process.env.MEDIA_RECOVERY_ENABLED
  const originalFile = prisma.file.findFirst, originalConfig = prisma.s3StorageConfig.findFirstOrThrow
  const originalRecoveryMany = prisma.mediaRecoveryJob.findMany
  const state: FixtureState = { current: file(), restricted: false, etag: '"etag-v1"', bytes: 3, heads: 0,
    modified: modifiedAt, recoveryRows: [] }
  process.env.RENDITION_ROOT = root
  process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
  process.env.MEDIA_RECOVERY_ENABLED = 'true'
  const originalArtifact = prisma.privateArtifact.findFirst
  Reflect.set(prisma.privateArtifact, 'findFirst', async ({ where }: any) => {
    assert.equal(where.userId, state.current.userId)
    assert.equal(where.accountId, state.current.connectedAccountId)
    assert.equal(where.fileId, state.current.id)
    assert.equal(where.bytes, 42n)
    assert.equal(where.digest, digest)
    assert.equal(where.deleteAfter, null)
    return { objectKey: where.objectKey, verifiedEtag: '"etag-v1"', verifiedVersion: null, verifiedModifiedAt: modifiedAt }
  })
  const encrypted = encryptText('fixture')
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({ region: 'us-east-1', endpoint: 'https://storage.example.test',
    forcePathStyle: true, bucket: 'fixture', accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted }))
  Reflect.set(prisma.file, 'findFirst', async ({ where }: any) => {
    const current = state.current
    return current.id === where.id && current.userId === where.userId && current.status === where.status &&
      current.deletedAt === where.deletedAt && current.provider === where.provider ? current : null
  })
  Reflect.set(prisma.mediaRecoveryJob, 'findMany', async ({ where }: any) => where.OR
    ? (state.restricted ? [{ sourceSha256: 'digest', file: { contentSha256: 'digest' } }] : [])
    : state.recoveryRows)
  const send = spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown) => {
    assert.ok(command instanceof HeadObjectCommand)
    state.heads++
    state.onHead?.()
    const key = command.input.Key!
    const artifact = key.startsWith('.9drive-private/')
    return { ETag: state.etag, LastModified: state.modified, ContentLength: state.bytes, ContentType: artifact ? 'image/webp' : 'image/jpeg',
      ...(artifact && { ChecksumSHA256: Buffer.from(digest, 'hex').toString('base64') }), $metadata: { httpStatusCode: 200 } }
  }) as typeof S3Client.prototype.send)
  try { await mkdir(processingDir(id), { recursive: true }); await run(state) }
  finally {
    discardPreviewCheck(id); send.mockRestore()
    Reflect.set(prisma.privateArtifact, 'findFirst', originalArtifact)
    Reflect.set(prisma.file, 'findFirst', originalFile)
    Reflect.set(prisma.mediaRecoveryJob, 'findMany', originalRecoveryMany)
    Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', originalConfig)
    if (oldRoot === undefined) delete process.env.RENDITION_ROOT; else process.env.RENDITION_ROOT = oldRoot
    if (oldEnforce === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS; else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = oldEnforce
    if (oldDelivery === undefined) delete process.env.MEDIA_RECOVERY_ENABLED; else process.env.MEDIA_RECOVERY_ENABLED = oldDelivery
    await rm(root, { recursive: true, force: true })
  }
}
const job = (overrides: Record<string, unknown> = {}) => ({ id, task: 'image.rendition', userId: 'owner', inputBytes: 3n,
  leaseExpiresAt: new Date(Date.now() + 60_000), ...overrides }) as ProcessingJob
const ref = (current: FileFixture) => ({ id: current.id, version: sourceVersion(current as never), size: 3 })

test('direct source preparation records metadata only and revalidates recovery, version and provider proof', async () => {
  await fixture(async state => {
    const check = await prepareSource(id, { userId: 'owner', inputBytes: 3n, ref: ref(state.current), signal: new AbortController().signal })
    const record = JSON.parse(await readFile(path.join(processingDir(id), 'source.json'), 'utf8'))
    assert.deepEqual(record, { id: 'file', version: sourceVersion(state.current as never), etag: '"etag-v1"' })
    assert.equal((await processingSource(job()))?.file.providerFileId, 'original')
    await check()
    state.restricted = true
    await assert.rejects(check, { code: 'PREVIEW_UNAVAILABLE' })
    await assert.rejects(processingSource(job()), { code: 'PREVIEW_UNAVAILABLE' })
    state.restricted = false
    state.etag = '"etag-v2"'
    await assert.rejects(check, { code: 'RENDITION_SOURCE_CHANGED' })
    state.etag = '"etag-v1"'
    state.current = { ...state.current, providerFileId: 'replaced' }
    await assert.rejects(check, { code: 'RENDITION_SOURCE_CHANGED' })
    await assert.rejects(processingSource(job()), { code: 'RENDITION_SOURCE_CHANGED' })
  })
})

test('direct source rejects wrong owner, deleted files, account revocation and unsupported provider', async () => {
  await fixture(async state => {
    await prepareSource(id, { userId: 'owner', inputBytes: 3n, ref: ref(state.current), signal: new AbortController().signal })
    await assert.rejects(processingSource(job({ userId: 'other' })), { code: 'RENDITION_SOURCE_CHANGED' })
    const original = state.current
    for (const changed of [
      { ...original, status: 'deleted' }, { ...original, deletedAt: new Date() },
      { ...original, provider: 'google_drive' }, { ...original, connectedAccount: { ...original.connectedAccount, status: 'revoked' } },
      { ...original, sizeBytes: 4n },
    ]) {
      state.current = changed as FileFixture
      await assert.rejects(processingSource(job()))
    }
  })
})

test('AI and people preview tickets require a current registered producer and verified bounded receipt', async () => {
  await fixture(async state => {
    state.bytes = 42
    const preview = { key: `.9drive-private/processing/${id}/frame-0.webp/${digest}`, bytes: 42, digest, mime: 'image/webp' as const }
    const check = await prepareSource(id, { userId: 'owner', inputBytes: 42n,
      ref: { ...ref(state.current), size: 42, preview }, signal: new AbortController().signal })
    assert.equal(state.heads, 1)
    const personJob = job({ task: 'people.thumbnail', inputBytes: 42n })
    await assert.rejects(processingSource(personJob), { code: 'RENDITION_SOURCE_CHANGED' })
    let allowed = true
    registerPreviewCheck(id, async () => { if (!allowed) throw new Error('revoked') })
    const source = await processingSource(personJob)
    assert.deepEqual(source?.preview, preview)
    let ticket: any
    const res = { set: () => res, json: (value: unknown) => { ticket = value } } as unknown as Response
    const serve = () => serveProviderInput(res, { job: personJob, check: async () => {} })
    assert.equal(await serve(), true)
    assert.equal(ticket.etag, state.etag)
    assert.ok(new URL(ticket.url).searchParams.get('X-Amz-SignedHeaders')?.split(';').includes('if-match'))
    state.etag = '""'
    await serve()
    assert.equal(ticket.lastModified, modifiedAt.toUTCString())
    assert.equal(ticket.sha256, digest)
    assert.equal(ticket.etag, undefined)
    assert.ok(new URL(ticket.url).searchParams.get('X-Amz-SignedHeaders')?.split(';').includes('if-unmodified-since'))
    state.modified = new Date(modifiedAt.getTime() + 1000)
    ticket = undefined
    await assert.rejects(serve, { code: 'ARTIFACT_STALE' })
    assert.equal(ticket, undefined)
    state.modified = modifiedAt
    state.etag = '"changed"'
    await assert.rejects(serve, { code: 'ARTIFACT_STALE' })
    assert.equal(ticket, undefined)
    state.etag = '"etag-v1"'
    await check()
    allowed = false
    await assert.rejects(processingSource(personJob), /revoked/)
    allowed = true
    registerPreviewCheck(id, async () => { discardPreviewCheck(id) })
    await assert.rejects(processingSource(personJob), { code: 'RENDITION_SOURCE_CHANGED' })
    registerPreviewCheck(id, async () => {})
    await assert.rejects(processingSource(job({ task: 'ai.preview', inputBytes: 42n })), { code: 'RENDITION_SOURCE_CHANGED' })
    state.restricted = true
    await assert.rejects(processingSource(personJob), { code: 'PREVIEW_UNAVAILABLE' })
  })
})


test('unidentified or byte-based legacy sources cannot become direct input tickets', async () => {
  await fixture(async state => {
    assert.equal(await processingSource(job()), null)
    const metadata = path.join(processingDir(id), 'source.json')
    for (const value of [
      'legacy media bytes',
      JSON.stringify({ id: state.current.id, version: sourceVersion(state.current as never) }),
      JSON.stringify({ id: state.current.id, version: sourceVersion(state.current as never), etag: '"etag"', data: 'base64-media' }),
    ]) {
      await writeFile(metadata, value)
      await assert.rejects(processingSource(job()))
    }
    assert.equal(state.heads, 0)
  })
})

test('recovery pin persists in source metadata, verifies the recovered artifact and skips original restriction checks', async () => {
  await fixture(async state => {
    state.current = { ...state.current, mimeType: 'image/webp' }
    state.restricted = true
    state.bytes = 42
    state.recoveryRows = [recoveryRow(state.current)]
    const version = sourceVersion(state.current as never)
    const check = await prepareSource(id, { userId: 'owner', inputBytes: 42n,
      ref: { id: 'file', version, size: 42, recoveryPin }, signal: new AbortController().signal })
    const record = JSON.parse(await readFile(path.join(processingDir(id), 'source.json'), 'utf8'))
    assert.deepEqual(record, { id: 'file', version, recoveryPin })
    assert.equal(state.heads, 1)
    const source = await processingSource(job({ inputBytes: 42n }))
    assert.equal(source?.recoveryPin, recoveryPin)
    assert.equal(source?.etag, undefined)
    assert.equal(source?.preview, undefined)
    await check()
    state.recoveryRows = []
    await assert.rejects(check, { code: 'PREVIEW_UNAVAILABLE' })
    await assert.rejects(processingSource(job({ inputBytes: 42n })), { code: 'PREVIEW_UNAVAILABLE' })
  })
})

test('recovery sources reject mismatched, malformed and unavailable pins', async () => {
  await fixture(async state => {
    state.current = { ...state.current, mimeType: 'image/webp' }
    state.bytes = 42
    state.recoveryRows = [recoveryRow(state.current)]
    const version = sourceVersion(state.current as never)
    const signal = new AbortController().signal
    await assert.rejects(prepareSource(id, { userId: 'owner', inputBytes: 42n,
      ref: { id: 'file', version, size: 42, recoveryPin: `recovery:${artifactKey}:${'f'.repeat(64)}` }, signal }),
      { code: 'PREVIEW_UNAVAILABLE' })
    await assert.rejects(readFile(path.join(processingDir(id), 'source.json')), { code: 'ENOENT' })
    await assert.rejects(prepareSource(id, { userId: 'owner', inputBytes: 41n,
      ref: { id: 'file', version, size: 41, recoveryPin }, signal }), { code: 'RENDITION_SOURCE_CHANGED' })
    const metadata = path.join(processingDir(id), 'source.json')
    await writeFile(metadata, JSON.stringify({ id: 'file', version, recoveryPin: `recovery:${artifactKey}:${'f'.repeat(64)}` }))
    await assert.rejects(processingSource(job({ inputBytes: 42n })), { code: 'PREVIEW_UNAVAILABLE' })
    await writeFile(metadata, JSON.stringify({ id: 'file', version, recoveryPin: 'recovery:bad:pin' }))
    await assert.rejects(processingSource(job({ inputBytes: 42n })))
    await writeFile(metadata, JSON.stringify({ id: 'file', version }))
    await assert.rejects(processingSource(job({ inputBytes: 42n })), { code: 'RENDITION_SOURCE_CHANGED' })
  })
})

test('preview and recovery pins keep preview bytes and signed preview tickets for crops', async () => {
  await fixture(async state => {
    state.restricted = true
    state.bytes = 42
    const preview = { key: `.9drive-private/processing/${id}/frame-0.webp/${digest}`, bytes: 42, digest, mime: 'image/webp' as const }
    state.recoveryRows = [recoveryRow(state.current, { outputBytes: 50n })]
    const version = sourceVersion(state.current as never)
    const check = await prepareSource(id, { userId: 'owner', inputBytes: 42n,
      ref: { id: 'file', version, size: 42, preview, recoveryPin }, signal: new AbortController().signal })
    assert.equal(state.heads, 1)
    const record = JSON.parse(await readFile(path.join(processingDir(id), 'source.json'), 'utf8'))
    assert.deepEqual(record, { id: 'file', version, preview, recoveryPin })
    await check()
    const personJob = job({ task: 'people.thumbnail', inputBytes: 42n })
    registerPreviewCheck(id, async () => {})
    const source = await processingSource(personJob)
    assert.deepEqual(source?.preview, preview)
    assert.equal(source?.recoveryPin, recoveryPin)
    let ticket: any
    const res = { set: () => res, json: (value: unknown) => { ticket = value } } as unknown as Response
    assert.equal(await serveProviderInput(res, { job: personJob, check: async () => {} }), true)
    assert.ok(new URL(ticket.url).pathname.includes(preview.key))
    assert.ok(!new URL(ticket.url).pathname.includes('original'))
    ticket = undefined
    state.recoveryRows = []
    await assert.rejects(serveProviderInput(res, { job: personJob, check: async () => {} }), { code: 'PREVIEW_UNAVAILABLE' })
    assert.equal(ticket, undefined)
  })
})

test('recovery input tickets target the recovered artifact and fail if the publication is revoked during signing', async () => {
  await fixture(async state => {
    state.current = { ...state.current, mimeType: 'image/webp' }
    state.restricted = true
    state.bytes = 42
    state.recoveryRows = [recoveryRow(state.current)]
    const version = sourceVersion(state.current as never)
    await prepareSource(id, { userId: 'owner', inputBytes: 42n,
      ref: { id: 'file', version, size: 42, recoveryPin }, signal: new AbortController().signal })
    const currentJob = job({ inputBytes: 42n })
    const source = await processingSource(currentJob)
    assert.equal(source?.file.providerFileId, 'original')
    let ticket: any
    const res = { set: () => res, json: (value: unknown) => { ticket = value } } as unknown as Response
    assert.equal(await serveProviderInput(res, { job: currentJob, check: async () => {} }), true)
    const url = new URL(ticket.url)
    assert.ok(url.pathname.includes(recoveryObjectKey(state.current as never, artifactKey)))
    assert.ok(!url.pathname.includes('/original'))
    assert.equal(ticket.etag, state.etag)
    ticket = undefined
    state.onHead = () => { state.recoveryRows = [] }
    await assert.rejects(serveProviderInput(res, { job: currentJob, check: async () => {} }), { code: 'PREVIEW_UNAVAILABLE' })
    assert.equal(ticket, undefined)
  })
})

test('dispatch rejects a range source whose size differs from the source reference', async () => {
  await fixture(async state => {
    state.current = { ...state.current, mimeType: 'image/webp' }
    state.bytes = 42
    state.recoveryRows = [recoveryRow(state.current)]
    const version = sourceVersion(state.current as never)
    const originalPolicy = prisma.workerPolicy.findUnique
    const originalUpdate = prisma.processingJob.updateMany
    Reflect.set(prisma.workerPolicy, 'findUnique', async () => ({ routing: '{}' }))
    Reflect.set(prisma.processingJob, 'updateMany', async () => ({ count: 0 }))
    try {
      const { dispatch } = await import('../src/modules/workers/dispatch.js')
      await assert.rejects(dispatch({ userId: 'owner', task: 'image.rendition',
        sourceRef: { id: 'file', version, size: 42, recoveryPin },
        rangeSource: { size: 41 }, params: {}, signal: new AbortController().signal }), /Invalid range source/)
    } finally {
      Reflect.set(prisma.workerPolicy, 'findUnique', originalPolicy)
      Reflect.set(prisma.processingJob, 'updateMany', originalUpdate)
    }
  })
})

test('AI preview range over recovered bytes signs the recovery artifact and rechecks the pin after signing', async () => {
  const { env } = await import('../src/config/env.js')
  const { createProcessingRouter } = await import('../src/modules/workers/processing.routes.js')
  const { registerRange, discardRange } = await import('../src/modules/workers/processing-range.js')
  const { tokenHash } = await import('../src/modules/workers/runtime.js')
  const { errorMiddleware } = await import('../src/middleware/error.middleware.js')
  const previousAi = env.AI_ENABLED
  env.AI_ENABLED = true
  const token = 'route-worker-token'
  const lease = 'route-lease-token'
  try {
    await fixture(async state => {
      state.current = { ...state.current, mimeType: 'image/webp' }
      state.restricted = true
      state.bytes = 42
      state.recoveryRows = [recoveryRow(state.current)]
      const version = sourceVersion(state.current as never)
      await prepareSource(id, { userId: 'owner', inputBytes: 42n,
        ref: { id: 'file', version, size: 42, recoveryPin }, signal: new AbortController().signal })
      registerPreviewCheck(id, async () => {})
      registerRange(id, { size: 42, signal: new AbortController().signal, check: async () => {} })
      const worker = { id: 'worker-1', userId: 'owner', credentialHash: tokenHash(token), status: 'active', managedKey: null,
        processingGrants: ['ai.preview'], processingTasks: ['ai.preview'], processingHeartbeatAt: new Date(),
        processingConcurrency: 1, processingResources: null, processingCapabilities: null,
        user: { status: 'active', role: 'user' } }
      const now = Date.now()
      const jobRow = { id, userId: 'owner', workerId: worker.id, status: 'leased', leaseHash: tokenHash(lease),
        leaseExpiresAt: new Date(now + 60_000), expiresAt: new Date(now + 120_000),
        task: 'ai.preview', inputBytes: 42n, params: { inputMode: 'range', sizeBytes: 42 } }
      const originalRegistered = prisma.registeredWorker.findFirst
      const originalJobFind = prisma.processingJob.findFirst
      Reflect.set(prisma.registeredWorker, 'findFirst', async () => worker)
      Reflect.set(prisma.processingJob, 'findFirst', async () => jobRow)
      const app = express()
      app.use('/worker/v2/processing', createProcessingRouter())
      app.use(errorMiddleware)
      const server: Server = app.listen(0, '127.0.0.1')
      try {
        await once(server, 'listening')
        const address = server.address()
        assert.ok(address && typeof address !== 'string')
        const uri = `http://127.0.0.1:${address.port}/worker/v2/processing/jobs/${id}/input`
        const headers = { Authorization: `Bearer ${token}`, 'X-Worker-Lease': lease, Range: 'bytes=10-20' }
        const invalid = await fetch(uri, { headers: { ...headers, Range: 'bytes=40-50' } })
        assert.equal(invalid.status, 416)
        assert.equal((await invalid.json() as { code: string }).code, 'INVALID_RANGE')
        const response = await fetch(uri, { headers })
        assert.equal(response.status, 200)
        const ticket = await response.json() as { url: string; etag?: string }
        const signed = new URL(ticket.url)
        assert.ok(signed.pathname.includes(recoveryObjectKey(state.current as never, artifactKey)))
        assert.ok(!signed.pathname.includes('/original'))
        assert.equal(ticket.etag, state.etag)
        const signedHeaders = signed.searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []
        assert.ok(signedHeaders.includes('range'))
        assert.ok(signedHeaders.includes('if-match'))
        state.onHead = () => { state.recoveryRows = [] }
        const revoked = await fetch(uri, { headers })
        assert.equal(revoked.status, 404)
        assert.equal((await revoked.json() as { code: string }).code, 'PREVIEW_UNAVAILABLE')
      } finally {
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        discardRange(id)
        Reflect.set(prisma.registeredWorker, 'findFirst', originalRegistered)
        Reflect.set(prisma.processingJob, 'findFirst', originalJobFind)
      }
    })
  } finally {
    env.AI_ENABLED = previousAi
  }
})
