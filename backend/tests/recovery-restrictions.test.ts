import { test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = require('../src/config/prisma.js')
const { requiresRecoveryPresentation } = require('../src/modules/recovery/restrictions.js')
const { makeFilePublic, getViewUrl } = require('../src/modules/files/file-route-sharing.js')
const { redirectToStorage } = require('../src/modules/files/signed-file.js')
const { deliverMedia, deliverMedium } = require('../src/modules/renditions/delivery.js')

const file = { id: 'file', userId: 'owner', provider: 'google_drive', connectedAccountId: 'account',
  providerFileId: 'provider-file', sizeBytes: 10n, checksum: null, mimeType: 'video/mp4' }

test('restrictions include ambiguous outcomes and require a matching verified digest', async () => {
  const previous = process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
  let where: any
  let row: any = { sourceSha256: 'source', file: { contentSha256: 'source' } }
  const db = { mediaRecoveryJob: { findMany: async (args: any) => { where = args.where; return [row] } } }
  try {
    assert.equal(await requiresRecoveryPresentation(file, db), true)
    assert.deepEqual(where.OR[0], { previewRestricted: true })
    assert.deepEqual(where.OR[2], { status: 'UNAVAILABLE', outcome: 'UNAVAILABLE', reasonCode: 'AMBIGUOUS_PRESENTATION' })
    assert.equal(where.userId, 'owner')
    assert.equal(where.file.pendingSha256, null)
    row = { sourceSha256: 'old', file: { contentSha256: 'new' } }
    assert.equal(await requiresRecoveryPresentation(file, db), false)
    row = { sourceSha256: null, file: { contentSha256: null } }
    assert.equal(await requiresRecoveryPresentation(file, db), false)
    row.previewRestricted = true
    assert.equal(await requiresRecoveryPresentation(file, db), true)
    delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    const directory = process.env.MEDIA_RECOVERY_DIRECTORY
    delete process.env.MEDIA_RECOVERY_DIRECTORY
    try { assert.equal(await requiresRecoveryPresentation(file, db), false) }
    finally { if (directory !== undefined) process.env.MEDIA_RECOVERY_DIRECTORY = directory }
  } finally {
    if (previous === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = previous
  }
})

test('provider view and public sharing reject restricted originals before contacting Google', async () => {
  const previous = process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  const findFile = prisma.file.findFirstOrThrow
  const findJob = prisma.mediaRecoveryJob.findFirst
  const findJobs = prisma.mediaRecoveryJob.findMany
  process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
  prisma.file.findFirstOrThrow = async () => ({ ...file, connectedAccount: {} })
  prisma.mediaRecoveryJob.findMany = async () => [{ sourceSha256: 'source', file: { contentSha256: 'source' } }]
  const req = { user: { id: 'owner' }, params: { id: file.id } }
  try {
    for (const handler of [makeFilePublic, getViewUrl]) {
      await assert.rejects(handler(req, {}), (error: any) => error.code === 'PREVIEW_UNAVAILABLE')
    }
  } finally {
    prisma.file.findFirstOrThrow = findFile
    prisma.mediaRecoveryJob.findFirst = findJob
    prisma.mediaRecoveryJob.findMany = findJobs
    if (previous === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = previous
  }
})

test('ambiguous editorial outcome denies legacy streams and existing renditions', async () => {
  const previous = process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  const findJob = prisma.mediaRecoveryJob.findFirst
  const findJobs = prisma.mediaRecoveryJob.findMany
  process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
  prisma.mediaRecoveryJob.findMany = async ({ where }: any) => {
    assert.ok(where.OR.some((item: any) => item.status === 'UNAVAILABLE' && item.reasonCode === 'AMBIGUOUS_PRESENTATION'))
    return [{ sourceSha256: 'source', file: { contentSha256: 'source' } }]
  }
  const res: any = { setHeader: () => {}, set: () => res }
  try {
    for (const operation of [
      () => redirectToStorage({ ...file, connectedAccount: {} }, { disposition: 'inline', res }),
      () => deliverMedia(file, { parts: ['media.json'], res }),
      () => deliverMedia(file, { parts: ['remux.mp4'], res }),
      () => deliverMedium(file, res),
    ]) await assert.rejects(operation(), (error: any) => error.code === 'PREVIEW_UNAVAILABLE')
  } finally {
    prisma.mediaRecoveryJob.findFirst = findJob
    prisma.mediaRecoveryJob.findMany = findJobs
    if (previous === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = previous
  }
})
