import { test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Prisma } from '@prisma/client'

process.env.DATABASE_URL = 'mysql://unused:unused@127.0.0.1:1/upload_admission_test'
const { assertUploadAdmission } = await import('../src/modules/uploads/upload-admission.js')
const admission = { userId: 'owner', expectedSha256: 'a'.repeat(64) }
const old = { id: 'unused', status: 's3_ready', createdAt: new Date(Date.now() - 360_000) }

function attempt(session: typeof old, race = false) {
  let locked = false
  let removed = false
  const tx = {
    $queryRaw: async () => { locked = true },
    uploadSession: {
      findFirst: async () => removed ? null : session,
      deleteMany: async ({ where }: { where: Prisma.UploadSessionWhereInput }) => {
        assert.ok(locked)
        assert.equal(session.status, 's3_ready')
        assert.ok(session.createdAt < new Date(Date.now() - 300_000))
        const { createdAt, ...scope } = where
        assert.ok(createdAt)
        assert.deepEqual(scope, { ...admission, status: 's3_ready', s3UpdatedAt: null, s3Offset: 0n, s3UploadId: null })
        removed = !race
        return { count: Number(removed) }
      },
    },
    file: { findFirst: async () => null },
  }
  return assertUploadAdmission(tx as unknown as Prisma.TransactionClient, admission)
}

test('reselecting a file reclaims only a stale unused S3 reservation under the owner lock', async () => {
  await attempt(old)
  const conflict = { code: 'UPLOAD_IN_PROGRESS' }
  await assert.rejects(attempt({ ...old, createdAt: new Date() }), conflict)
  await assert.rejects(attempt(old, true), conflict)
  for (const status of ['s3_sending', 's3_multipart', 's3_busy', 'uploading']) {
    await assert.rejects(attempt({ ...old, status }), conflict)
  }
})
