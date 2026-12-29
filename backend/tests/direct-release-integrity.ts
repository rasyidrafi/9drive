import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { DeliveryFixture } from './direct-release-delivery.js'

type Fixture = Pick<DeliveryFixture, 'accountId' | 'auth' | 'base' | 'call' | 'png' | 'prisma'>
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const mismatch = 'UPLOAD_DIGEST_MISMATCH'

export async function queueMismatchedUpload({ accountId, auth, base, call, png, prisma }: Fixture) {
  const expected = Buffer.from(png)
  expected[expected.length - 1] ^= 1
  const declaration = { fileName: 'mismatch.png', mimeType: 'image/png', sizeBytes: String(expected.length),
    sha256: sha(expected), targetAccountId: accountId }
  const { sessionId: id } = await call('/uploads/resumable/init', declaration) as { sessionId: string }
  const part = { offset: 0, bytes: png.length, sha256: sha(png) }
  const signed = await call(`/uploads/resumable/part/${id}`, part)
  const put = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: new Uint8Array(png) })
  assert.ok(put.ok)
  assert.equal((await call(`/uploads/resumable/ack/${id}`, part)).status, 'completed')
  const request = (route: string, method = 'GET') => fetch(base + route, { method, redirect: 'manual',
    headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' })
  const pending = await request(`/files/${id}/download`)
  assert.equal(pending.status, 409)
  assert.equal((await pending.json() as { code: string }).code, 'UPLOAD_VERIFICATION_PENDING')
  const fileIds = [id]
  assert.deepEqual((await call('/files/batch/verification', { fileIds })).files, [])
  assert.equal((await call('/compression/jobs', { fileIds, folderIds: [], expectedMode: 'replace' })).queued, 1)
  const { archiveId } = await call('/files/batch-download', { fileIds })
  return async () => {
    const deadline = Date.now() + 30_000
    const read = () => prisma.file.findUniqueOrThrow({ where: { id } })
    let file = await read()
    while (file.contentSha256 === null && Date.now() < deadline) { await delay(100); file = await read() }
    assert.equal(file.status, 'integrity_failed')
    assert.equal(file.contentSha256, sha(png))
    assert.equal(file.pendingSha256, declaration.sha256)
    assert.equal(file.originalSha256, null)
    const session = await request(`/uploads/resumable/status/${id}`)
    assert.equal(session.status, 409)
    assert.equal((await session.json() as { code: string }).code, mismatch)
    const detail = await request(`/files/${id}`)
    const exposed = (await detail.json() as { file: Record<string, unknown> }).file
    assert.equal(exposed.integrityError, mismatch)
    const result = await call('/files/batch/verification', { fileIds })
    assert.deepEqual(result.files, [{ id, mimeType: file.mimeType, thumbnailVersion: exposed.thumbnailVersion, integrityError: mismatch }])
    assert.ok(!('contentSha256' in exposed || 'pendingSha256' in exposed))
    const where = { fileId: id }
    assert.equal((await prisma.compressionJob.findFirstOrThrow({ where })).errorCode, mismatch)
    assert.equal((await prisma.mediaRecoveryJob.findFirstOrThrow({ where })).reasonCode, mismatch)
    assert.equal((await prisma.mediaJob.findFirstOrThrow({ where })).status, 'cancelled')
    assert.equal((await call('/files/batch-download', { archiveId })).status, 'failed')
    for (const endpoint of ['download', 'share', 'preview-token', 'thumbnail']) {
      const response = await request(`/files/${id}/${endpoint}`, endpoint === 'share' || endpoint === 'preview-token' ? 'POST' : 'GET')
      assert.equal(response.status, 404, endpoint)
      assert.equal(response.headers.get('location'), null)
      await response.body?.cancel()
    }
    await call('/files/batch', { fileIds }, 'DELETE')
    assert.equal((await read()).status, 'deleted')
    await call('/files/batch/restore', { fileIds })
    assert.equal((await read()).status, 'integrity_failed')
    const retry = await call('/uploads/resumable/init', declaration)
    assert.notEqual(retry.sessionId, id)
    await call(`/uploads/resumable/${retry.sessionId}`, {}, 'DELETE')
  }
}
