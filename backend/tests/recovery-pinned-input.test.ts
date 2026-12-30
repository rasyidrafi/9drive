import { test } from 'bun:test'
import assert from 'node:assert/strict'
import type { File, Prisma } from '@prisma/client'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = await import('../src/config/prisma.js')
const { recoveryObjectKey } = await import('../src/modules/recovery/direct-key.js')
const { sourceVersion } = await import('../src/modules/media/version.js')
const { requiresRecoveryPresentation } = await import('../src/modules/recovery/restrictions.js')
const { recoveryPresentationInput, pinnedRecoveryPresentation, cropRecoveryPin, cropRecoveryInput } = await import(
  '../src/modules/media/recovered-input.js'
)

const artifactKey = 'a'.repeat(64)
const digest = 'b'.repeat(64)
const file = {
  id: 'file', userId: 'owner', provider: 's3', connectedAccountId: 'account',
  providerFileId: 'provider-file', checksum: 'checksum', sizeBytes: 500n, mimeType: 'image/webp',
  contentSha256: 'e'.repeat(64), pendingSha256: null, status: 'active', deletedAt: null,
} as unknown as File
const restriction = { previewRestricted: true, sourceSha256: file.contentSha256, file: { contentSha256: file.contentSha256 } }

type Db = Pick<Prisma.TransactionClient, 'mediaRecoveryJob'>
function mockDb({ restriction: restrictionRows = [], rows = [] }: { restriction?: unknown[]; rows?: unknown[] }) {
  const calls = { findMany: [] as any[] }
  const db = {
    mediaRecoveryJob: {
      findMany: async (args: any) => {
        calls.findMany.push(args)
        return args.where.OR !== undefined ? restrictionRows : rows
      },
    },
  } as unknown as Db
  return { db, calls }
}

function withPrismaRows(rows: unknown[]) {
  const original = prisma.mediaRecoveryJob.findMany
  Reflect.set(prisma.mediaRecoveryJob, 'findMany', async () => rows)
  return () => { Reflect.set(prisma.mediaRecoveryJob, 'findMany', original) }
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job', userId: file.userId, fileId: file.id, sourceVersion: sourceVersion(file),
    sourceSha256: file.contentSha256, policyVersion: 2, completedAt: new Date('2025-01-01T00:00:00Z'),
    status: 'READY', outcome: 'REPAIRED', artifactKey, outputDigest: digest,
    outputMime: file.mimeType, outputBytes: 321n, coverageSummary: null,
    file: { contentSha256: file.contentSha256 },
    ...overrides,
  }
}

function setRecoveryEnv({ delivery, enforce }: { delivery?: string; enforce?: string }) {
  const previous = {
    delivery: process.env.MEDIA_RECOVERY_ENABLED,
    enforce: process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS,
  }
  if (delivery === undefined) delete process.env.MEDIA_RECOVERY_ENABLED
  else process.env.MEDIA_RECOVERY_ENABLED = delivery
  if (enforce === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = enforce
  return () => {
    if (previous.delivery === undefined) delete process.env.MEDIA_RECOVERY_ENABLED
    else process.env.MEDIA_RECOVERY_ENABLED = previous.delivery
    if (previous.enforce === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = previous.enforce
  }
}

const previewUnavailable = (error: any) => error.code === 'PREVIEW_UNAVAILABLE' && error.status === 404

test('unrestricted crops keep the original preview without a recovery pin', async () => {
  const restore = setRecoveryEnv({ delivery: 'true' })
  const { db, calls } = mockDb({})
  try {
    assert.equal(await cropRecoveryPin(file, db), null)
    assert.deepEqual(await cropRecoveryInput(file, db), { pin: null, bytes: 500, mime: 'image/webp' })
    assert.equal(calls.findMany.length, 2)
    assert.ok(calls.findMany.every(call => call.where.OR !== undefined))
  } finally {
    restore()
  }
})

test('restricted crops pin the repaired publication and reject stale pins', async () => {
  const restore = setRecoveryEnv({ delivery: 'true' })
  const restorePrisma = withPrismaRows([row()])
  const { db, calls } = mockDb({ restriction: [restriction], rows: [row()] })
  const expected = {
    pin: `recovery:${artifactKey}:${digest}`,
    artifact: { key: recoveryObjectKey(file, artifactKey), bytes: 321, mime: 'image/webp', digest },
  }
  try {
    assert.equal(await cropRecoveryPin(file, db), expected.pin)
    assert.deepEqual(await cropRecoveryInput(file, db), {
      pin: expected.pin, bytes: 321, mime: 'image/webp', artifact: expected.artifact,
    })
    assert.deepEqual(await pinnedRecoveryPresentation(file, expected.pin), expected.artifact)
    await assert.rejects(pinnedRecoveryPresentation(file, `recovery:${artifactKey}:${'f'.repeat(64)}`), previewUnavailable)
    const query = calls.findMany.at(-1)
    assert.equal(query.where.userId, file.userId)
    assert.equal(query.where.fileId, file.id)
    assert.equal(query.where.sourceVersion, sourceVersion(file))
    assert.equal(query.where.sourceSha256, file.contentSha256)
    assert.equal(query.where.status, 'READY')
    assert.deepEqual(query.where.artifactKey, { not: null })
    assert.deepEqual(query.where.outcome, { in: ['REPAIRED', 'PARTIAL'] })
    assert.equal(query.where.file.status, 'active')
    assert.equal(query.where.file.deletedAt, null)
    assert.equal(query.where.file.pendingSha256, null)
    assert.equal(query.where.file.connectedAccount.status, 'connected')
    assert.equal(query.where.file.user.status, 'active')
    assert.deepEqual(query.orderBy, [{ policyVersion: 'desc' }, { completedAt: 'desc' }])
  } finally {
    restorePrisma()
    restore()
  }
})

test('restricted crops block without usable delivery or a stable content digest', async () => {
  const restore = setRecoveryEnv({ delivery: 'false', enforce: 'true' })
  const { db, calls } = mockDb({ restriction: [restriction], rows: [row()] })
  try {
    assert.equal(await recoveryPresentationInput(file, db), undefined)
    await assert.rejects(cropRecoveryPin(file, db), previewUnavailable)
    await assert.rejects(cropRecoveryInput(file, db), previewUnavailable)
    await assert.rejects(pinnedRecoveryPresentation(file, `recovery:${artifactKey}:${digest}`), previewUnavailable)
  } finally {
    restore()
  }
  const enabled = setRecoveryEnv({ delivery: 'true' })
  try {
    const probe = mockDb({ restriction: [restriction], rows: [row()] })
    assert.equal(await recoveryPresentationInput({ ...file, contentSha256: null } as File, probe.db), undefined)
    assert.equal(await recoveryPresentationInput({ ...file, contentSha256: '' } as File, probe.db), undefined)
    assert.equal(await recoveryPresentationInput({ ...file, pendingSha256: digest } as File, probe.db), undefined)
    assert.equal(probe.calls.findMany.length, 0)
    assert.ok(calls.findMany.every(call => call.where.OR !== undefined))
  } finally {
    enabled()
  }
})

test('publication iteration skips unusable newer rows and returns the next satisfying repair', async () => {
  const restore = setRecoveryEnv({ delivery: 'true' })
  const olderKey = '9'.repeat(64)
  const olderDigest = '8'.repeat(64)
  const rows = [
    row({ outcome: 'NORMAL', artifactKey: '1'.repeat(64), outputDigest: '2'.repeat(64), policyVersion: 4 }),
    row({ artifactKey: '3'.repeat(64), outputDigest: '4'.repeat(64), outputMime: 'video/mp4', policyVersion: 3 }),
    row({ artifactKey: olderKey, outputDigest: olderDigest, outputBytes: 456n, policyVersion: 2 }),
  ]
  const restorePrisma = withPrismaRows(rows)
  const { db } = mockDb({ restriction: [restriction], rows })
  try {
    const pin = `recovery:${olderKey}:${olderDigest}`
    const artifact = { key: recoveryObjectKey(file, olderKey), bytes: 456, mime: 'image/webp', digest: olderDigest }
    assert.equal(await cropRecoveryPin(file, db), pin)
    assert.deepEqual(await cropRecoveryInput(file, db), { pin, bytes: 456, mime: 'image/webp', artifact })
    assert.deepEqual(await pinnedRecoveryPresentation(file, pin), artifact)
    const mismatched = mockDb({ restriction: [restriction], rows: [row({ outputMime: 'video/mp4' })] })
    await assert.rejects(cropRecoveryPin(file, mismatched.db), previewUnavailable)
    await assert.rejects(cropRecoveryInput(file, mismatched.db), previewUnavailable)
  } finally {
    restorePrisma()
    restore()
  }
})

test('restriction checks every row so a stale repair row cannot hide a valid repair in either order', async () => {
  const restore = setRecoveryEnv({ delivery: 'true' })
  const stale = {
    status: 'READY', outcome: 'REPAIRED', previewRestricted: false, sourceSha256: '1'.repeat(64),
    file: { contentSha256: file.contentSha256 },
  }
  const valid = row({ previewRestricted: false })
  const expectedPin = `recovery:${artifactKey}:${digest}`
  const expectedArtifact = { key: recoveryObjectKey(file, artifactKey), bytes: 321, mime: 'image/webp', digest }
  try {
    for (const restrictionRows of [[stale, valid], [valid, stale]]) {
      const { db } = mockDb({ restriction: restrictionRows, rows: [row()] })
      assert.equal(await requiresRecoveryPresentation(file, db), true)
      assert.equal(await cropRecoveryPin(file, db), expectedPin)
      assert.deepEqual(await cropRecoveryInput(file, db), {
        pin: expectedPin, bytes: 321, mime: 'image/webp', artifact: expectedArtifact,
      })
    }
    for (const restrictionRows of [[stale], [stale, { ...stale, sourceSha256: null }]]) {
      const { db } = mockDb({ restriction: restrictionRows, rows: [] })
      assert.equal(await requiresRecoveryPresentation(file, db), false)
      assert.equal(await cropRecoveryPin(file, db), null)
    }
  } finally {
    restore()
  }
})
