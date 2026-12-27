import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { File } from '@prisma/client'
import express from 'express'
import { once } from 'node:events'
import jwt from 'jsonwebtoken'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

test('all artifact routes check live access, scope, source version and byte ranges', async () => {
  const root = await mkdtemp(join(tmpdir(), 'media-delivery-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  process.env.RENDITION_ROOT = root
  const { prisma } = await import('../src/config/prisma.js')
  const { issuePreview } = await import('../src/modules/renditions/session.js')
  const { artifactDirectory } = await import('../src/modules/renditions/queue.js')
  const { fileRouter } = await import('../src/modules/files/file.routes.js')
  const { publicRouter } = await import('../src/modules/public/public.routes.js')
  const { hashToken } = await import('../src/utils/crypto.js')
  const { errorMiddleware } = await import('../src/middleware/error.middleware.js')
  const file = {
    id: 'test-file', userId: 'owner', provider: 's3', providerFileId: 'source',
    sizeBytes: 10n, checksum: 'a', connectedAccountId: 'account', status: 'active',
    mimeType: 'video/mp4', deletedAt: null,
  } as File
  let active = true
  const replace = (obj: object, key: string, fn: Function) => {
    const old = Reflect.get(obj, key)
    Reflect.set(obj, key, fn)
    onTestFinished(() => { Reflect.set(obj, key, old) })
  }
  replace(prisma.file, 'findFirst', async ({ where }: any) => {
    assert.equal(where.user.sessions.some.id, 'session')
    assert.equal(where.user.sessions.some.revokedAt, null)
    assert.equal(where.id, file.id)
    return active ? file : null
  })
  replace(prisma.fileShare, 'findFirst', async ({ where }: any) => {
    assert.equal(where.enabled, true)
    assert.ok(where.OR[1].expiresAt.gt instanceof Date)
    return active && where.tokenHash === hashToken('allowed') ? { file } : null
  })
  const dir = artifactDirectory(file)
  await mkdir(join(dir, 'hls/480p'), { recursive: true })
  await writeFile(join(dir, 'hls/480p/segment-0001.m4s'), '0123456789')
  await writeFile(join(dir, 'private.json'), 'not an artifact')
  const app = express().use('/files', fileRouter).use('/public', publicRouter).use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  onTestFinished(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  const preview = issuePreview(file, 'session').path
  assert.throws(() => jwt.verify(preview.split('/').at(-1)!, process.env.JWT_ACCESS_SECRET!))
  const shared = '/public/files/allowed/preview'
  const part = '/hls/480p/segment-0001.m4s'
  for (const url of [preview, shared]) {
    const response = await fetch(base + url + part, { headers: { Range: 'bytes=3-5' } })
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('content-range'), 'bytes 3-5/10')
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.equal(await response.text(), '345')
    assert.equal((await fetch(base + url + '/private.json')).status, 404)
    assert.equal((await fetch(base + url + '/..%2fprivate.webp')).status, 404)
    const suffix = await fetch(base + url + part, { headers: { Range: 'bytes=-2' } })
    assert.equal(suffix.status, 206)
    assert.equal(suffix.headers.get('content-range'), 'bytes 8-9/10')
    assert.equal(await suffix.text(), '89')
    const unsatisfiable = await fetch(base + url + part, { headers: { Range: 'bytes=11-12' } })
    assert.equal(unsatisfiable.status, 416)
    assert.equal(unsatisfiable.headers.get('content-range'), 'bytes */10')
    assert.equal(await unsatisfiable.text(), '')
  }
  assert.equal((await fetch(base + '/public/files/denied/preview' + part)).status, 404)
  assert.equal((await fetch(base + preview + 'broken' + part)).status, 404)
  file.checksum = 'b'
  assert.equal((await fetch(base + preview + '/media.json')).status, 404)
  file.checksum = 'a'
  active = false
  for (const url of [preview, shared]) assert.equal((await fetch(base + url + part)).status, 404)
})
