import { test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Prisma } from '@prisma/client'

process.env.DATABASE_URL = 'mysql://unused:unused@127.0.0.1:1/upload_admission_test'
const { assertUploadAdmission } = await import('../src/modules/uploads/upload-admission.js')
const admission = { userId: 'owner', expectedSha256: 'a'.repeat(64) }

test('multipart admission checks busy and resumable uploads under the owner lock', async () => {
  let locked = false
  let session = true
  const tx = {
    $queryRaw: async () => { locked = true },
    uploadSession: {
      findFirst: async ({ where }: { where: Prisma.UploadSessionWhereInput }) => {
        assert.ok(locked)
        assert.deepEqual(where.status, { in: ['s3_multipart', 's3_busy'] })
        assert.equal(where.userId, admission.userId)
        assert.equal(where.expectedSha256, admission.expectedSha256)
        return session ? { id: 'active' } : null
      },
    },
    file: { findFirst: async () => null },
  } as unknown as Prisma.TransactionClient
  await assert.rejects(assertUploadAdmission(tx, admission), { code: 'UPLOAD_IN_PROGRESS' })
  session = false
  locked = false
  await assertUploadAdmission(tx, admission)
  assert.ok(locked)
})
