import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { File, ProcessingJob } from '@prisma/client'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = require('../src/config/prisma.js')
const { enqueueRendition, renditionVersion } = require('../src/modules/renditions/queue.js')
const { sourceVersion } = require('../src/modules/media/version.js')
const { assertStagedRenditionAllowed } = require('../src/modules/workers/processing-source.js')

const file = { id: 'file', userId: 'owner', connectedAccountId: 'account', provider: 'google_drive',
  providerFileId: 'provider-file', mimeType: 'image/jpeg', sizeBytes: 3n, checksum: 'checksum',
  status: 'active', deletedAt: null, connectedAccount: { id: 'account', userId: 'owner', status: 'connected' } } as unknown as File

test('queued staged rendition and frame inputs recheck recovery and reject unidentified legacy frames', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'processing-recovery-'))
  const oldRoot = process.env.RENDITION_ROOT
  const oldEnforce = process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  const findFile = prisma.file.findFirst
  const findJob = prisma.mediaRecoveryJob.findFirst
  process.env.RENDITION_ROOT = root
  process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
  let restricted = false
  prisma.file.findFirst = async () => file
  prisma.mediaRecoveryJob.findFirst = async () => restricted ? { sourceSha256: 'digest', file: { contentSha256: 'digest' } } : null
  try {
    await enqueueRendition(file)
    const rendition = { userId: 'owner', task: 'image.rendition', inputBytes: 3n,
      params: { renditionVersion: renditionVersion(file) } } as unknown as ProcessingJob
    const frame = { ...rendition, task: 'video.frame', params: { sourceId: file.id, sourceVersion: sourceVersion(file) } } as ProcessingJob
    await assertStagedRenditionAllowed(rendition)
    await assertStagedRenditionAllowed(frame)
    restricted = true
    for (const job of [rendition, frame]) {
      await assert.rejects(assertStagedRenditionAllowed(job), (error: any) => error.code === 'PREVIEW_UNAVAILABLE')
    }
    restricted = false
    await assert.rejects(assertStagedRenditionAllowed({ ...frame, params: {} }))
    await assert.rejects(assertStagedRenditionAllowed({ ...rendition, userId: 'other' }))
    await assert.rejects(assertStagedRenditionAllowed({ ...rendition, params: { renditionVersion: '../bad' } }))
  } finally {
    prisma.file.findFirst = findFile
    prisma.mediaRecoveryJob.findFirst = findJob
    if (oldRoot === undefined) delete process.env.RENDITION_ROOT
    else process.env.RENDITION_ROOT = oldRoot
    if (oldEnforce === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = oldEnforce
    await rm(root, { recursive: true, force: true })
  }
})


test('provider source is revalidated after a recovery decision changes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'processing-provider-recovery-'))
  const oldRoot = process.env.RENDITION_ROOT
  const oldEnforce = process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  const findFile = prisma.file.findFirst
  const findJob = prisma.mediaRecoveryJob.findFirst
  process.env.RENDITION_ROOT = root
  process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
  const s3file = { ...file, provider: 's3', connectedAccount: { id: 'account', userId: 'owner', status: 'connected', provider: 's3' } }
  let restricted = false
  prisma.file.findFirst = async () => s3file
  prisma.mediaRecoveryJob.findFirst = async () => restricted ? { sourceSha256: 'digest', file: { contentSha256: 'digest' } } : null
  const { processingDir } = require('../src/modules/workers/processing-store.js')
  const { processingSource } = require('../src/modules/workers/processing-source.js')
  const id = '00000000-0000-4000-8000-000000000001'
  const job = { id, userId: 'owner', inputBytes: 3n, leaseExpiresAt: new Date(Date.now() + 60_000) } as ProcessingJob
  try {
    await mkdir(processingDir(id), { recursive: true })
    await writeFile(path.join(processingDir(id), 'source.json'), JSON.stringify({ id: file.id, version: sourceVersion(s3file), etag: 'etag' }))
    assert.ok(await processingSource(job))
    restricted = true
    await assert.rejects(processingSource(job), (error: any) => error.code === 'PREVIEW_UNAVAILABLE')
  } finally {
    prisma.file.findFirst = findFile
    prisma.mediaRecoveryJob.findFirst = findJob
    if (oldRoot === undefined) delete process.env.RENDITION_ROOT
    else process.env.RENDITION_ROOT = oldRoot
    if (oldEnforce === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = oldEnforce
    await rm(root, { recursive: true, force: true })
  }
})
