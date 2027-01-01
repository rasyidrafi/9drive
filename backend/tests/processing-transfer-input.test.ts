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


type FileFixture = ReturnType<typeof file>
type FixtureState = { current: FileFixture; etag: string; bytes: number; heads: number; modified: Date;
  onHead?: () => void }

async function fixture(run: (state: FixtureState) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'processing-input-'))
  const oldRoot = process.env.RENDITION_ROOT
  const originalFile = prisma.file.findFirst, originalConfig = prisma.s3StorageConfig.findFirstOrThrow
  const state: FixtureState = { current: file(), etag: '"etag-v1"', bytes: 3, heads: 0,
    modified: modifiedAt }
  process.env.RENDITION_ROOT = root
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
    Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', originalConfig)
    if (oldRoot === undefined) delete process.env.RENDITION_ROOT; else process.env.RENDITION_ROOT = oldRoot
    await rm(root, { recursive: true, force: true })
  }
}
const job = (overrides: Record<string, unknown> = {}) => ({ id, task: 'image.rendition', userId: 'owner', inputBytes: 3n,
  leaseExpiresAt: new Date(Date.now() + 60_000), ...overrides }) as ProcessingJob
const ref = (current: FileFixture) => ({ id: current.id, version: sourceVersion(current as never), size: 3 })

test('direct source preparation records metadata only and revalidates version and provider proof', async () => {
  await fixture(async state => {
    const check = await prepareSource(id, { userId: 'owner', inputBytes: 3n, ref: ref(state.current), signal: new AbortController().signal })
    const record = JSON.parse(await readFile(path.join(processingDir(id), 'source.json'), 'utf8'))
    assert.deepEqual(record, { id: 'file', version: sourceVersion(state.current as never), etag: '"etag-v1"' })
    assert.equal((await processingSource(job()))?.file.providerFileId, 'original')
    await check()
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
    Object.assign(state.current, { pendingSha256: 'pending' })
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

test('dispatch rejects a range source whose size differs from the source reference', async () => {
  await fixture(async state => {
    state.current = { ...state.current, mimeType: 'image/webp' }
    state.bytes = 42
    const version = sourceVersion(state.current as never)
    const originalPolicy = prisma.workerPolicy.findUnique
    const originalUpdate = prisma.processingJob.updateMany
    Reflect.set(prisma.workerPolicy, 'findUnique', async () => ({ routing: '{}' }))
    Reflect.set(prisma.processingJob, 'updateMany', async () => ({ count: 0 }))
    try {
      const { dispatch } = await import('../src/modules/workers/dispatch.js')
      await assert.rejects(dispatch({ userId: 'owner', task: 'image.rendition',
        sourceRef: { id: 'file', version, size: 42 },
        rangeSource: { size: 41 }, params: {}, signal: new AbortController().signal }), /Invalid range source/)
    } finally {
      Reflect.set(prisma.workerPolicy, 'findUnique', originalPolicy)
      Reflect.set(prisma.processingJob, 'updateMany', originalUpdate)
    }
  })
})


test('event preview dispatch gets one enqueue on failure or expired lease while other previews retain retries', async () => {
  await fixture(async state => {
    const created: Array<{ id: string; task: string; attempt: number; params: Record<string, unknown> }> = []
    const policy = spyOn(prisma.workerPolicy, 'findUnique').mockResolvedValue(null)
    const insert = spyOn(prisma.processingJob, 'create').mockImplementation((async ({ data }) => {
      created.push({ id: data.id!, task: data.task, attempt: data.attempt ?? 0,
        params: data.params as Record<string, unknown> })
      return job({ id: data.id })
    }) as typeof prisma.processingJob.create)
    let mode: 'failed' | 'expired' = 'failed'
    const read = spyOn(prisma.processingJob, 'findUniqueOrThrow').mockImplementation((async () => job({
      status: mode === 'failed' ? 'failed' : 'leased',
      leaseExpiresAt: mode === 'expired' ? new Date(Date.now() - 1) : new Date(Date.now() + 60_000),
      expiresAt: new Date(Date.now() + 60_000),
    })) as unknown as typeof prisma.processingJob.findUniqueOrThrow)
    const update = spyOn(prisma.processingJob, 'updateMany').mockResolvedValue({ count: 0 })
    const packet = spyOn(prisma, '$queryRaw').mockResolvedValue([{ packet: 1_048_576n }])
    const signal = new AbortController().signal
    const sourceRef = ref(state.current)
    const check = async () => true
    const readReceipts = async () => ({})
    const base = { userId: state.current.userId, task: 'ai.preview', signal, sourceRef, check, readReceipts }
    try {
      const { dispatch } = await import('../src/modules/workers/dispatch.js')
      await assert.rejects(dispatch({
        ...base, singleAttempt: true,
        params: { mediaTask: 'face.analysis', edge: 1536, mimeType: 'image/webp', singleFrame: false,
          adaptiveFace: 'events-v1' },
      }), /Processing attempts exhausted/)
      assert.deepEqual(created.map(({ task, attempt, params }) => [task, attempt, params.adaptiveFace]), [
        ['ai.preview', 0, 'events-v1'],
      ])

      created.length = 0
      mode = 'expired'
      await assert.rejects(dispatch({
        ...base, singleAttempt: true, rangeSource: { size: 3 },
        params: { mediaTask: 'face.analysis', edge: 1536, mimeType: 'video/mp4', singleFrame: false,
          adaptiveFace: 'events-v1', inputMode: 'range', sizeBytes: 3 },
      }), /Processing attempts exhausted/)
      assert.deepEqual(created.map(({ task, attempt, params }) => [task, attempt, params.adaptiveFace]), [
        ['ai.preview', 0, 'events-v1'],
      ])

      created.length = 0
      mode = 'failed'
      await assert.rejects(dispatch({
        ...base,
        params: { mediaTask: 'face.analysis', edge: 1536, mimeType: 'image/webp', singleFrame: false,
          adaptiveFace: true },
      }), /Processing attempts exhausted/)
      assert.deepEqual(created.map(({ task, attempt, params }) => [task, attempt, params.adaptiveFace]), [
        ['ai.preview', 0, true], ['ai.preview', 1, true], ['ai.preview', 2, true],
      ])
      assert.equal(new Set(created.map(({ id }) => id)).size, created.length)
    } finally {
      packet.mockRestore(); update.mockRestore(); read.mockRestore(); insert.mockRestore(); policy.mockRestore()
    }
  })
})

test('a queued rendition gets one dispatch attempt while an inline producer can retry', async () => {
  await fixture(async state => {
    const created: { id: string; task: string; attempt: number }[] = []
    const policy = spyOn(prisma.workerPolicy, 'findUnique').mockResolvedValue(null)
    const insert = spyOn(prisma.processingJob, 'create').mockImplementation((async ({ data }) => {
      created.push({ id: data.id!, task: data.task, attempt: data.attempt ?? 0 })
      return job({ id: data.id })
    }) as typeof prisma.processingJob.create)
    const read = spyOn(prisma.processingJob, 'findUniqueOrThrow').mockResolvedValue(job({
      status: 'failed', expiresAt: new Date(Date.now() + 60_000),
    }))
    const update = spyOn(prisma.processingJob, 'updateMany').mockResolvedValue({ count: 0 })
    const packet = spyOn(prisma, '$queryRaw').mockResolvedValue([{ packet: 1_048_576n }])
    try {
      const { dispatch } = await import('../src/modules/workers/dispatch.js')
      const options = { userId: state.current.userId, params: {}, signal: new AbortController().signal }
      await assert.rejects(dispatch({ ...options, task: 'image.rendition', sourceRef: ref(state.current) }), /attempts exhausted/)
      await assert.rejects(dispatch({ ...options, task: 'people.grouping', params: { request: {} } }), /attempts exhausted/)
      assert.deepEqual(created.map(({ task, attempt }) => [task, attempt]), [
        ['image.rendition', 0], ['people.grouping', 0], ['people.grouping', 1], ['people.grouping', 2],
      ])
      assert.equal(new Set(created.map(({ id }) => id)).size, created.length)
    } finally {
      packet.mockRestore(); update.mockRestore(); read.mockRestore(); insert.mockRestore(); policy.mockRestore()
    }
  })
})
