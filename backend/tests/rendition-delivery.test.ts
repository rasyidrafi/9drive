import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { File } from '@prisma/client'
import express from 'express'
import { randomUUID } from 'node:crypto'
import { receipt, verifiedHeads, signingFixture, assertStorageRedirect } from './artifact-delivery-fixture.js'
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
  const { artifactDirectory, renditionVersion } = await import('../src/modules/renditions/queue.js')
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
  replace(prisma.s3StorageConfig, 'findFirstOrThrow', await signingFixture())
  replace(prisma.file, 'findUnique', async () => active ? file : null)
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
  await mkdir(dir, { recursive: true })
  const job = randomUUID()
  const master = receipt(job, 'master.m3u8', 'application/vnd.apple.mpegurl')
  const name = '480p-segment-0001.m4s'
  let replaced = false
  await verifiedHeads(key => ({ bytes: 256, mime: key.includes('.m4s/') ? 'video/iso.segment' : 'application/vnd.apple.mpegurl',
    etag: replaced ? '"changed"' : '"verified"' }))
  const segment = receipt(job, name, 'video/iso.segment')
  await writeFile(join(dir, name), JSON.stringify(segment))
  await writeFile(join(dir, 'master.m3u8'), JSON.stringify(master))
  await writeFile(join(dir, '.manifest.json'), JSON.stringify({
    version: renditionVersion(file), state: 'ready', bytes: master.bytes + segment.bytes,
    publishedAt: Date.now(), hls: 'master.m3u8',
  }))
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
  const part = '/' + name
  for (const url of [preview, shared]) {
    for (const range of ['bytes=3-5', 'bytes=-2', 'bytes=999-1000']) {
      const response = await fetch(base + url + part, { redirect: 'manual', headers: { Range: range } })
      await assertStorageRedirect(response, segment.key)
    }
    assert.equal((await fetch(base + url + '/private.json')).status, 404)
    assert.equal((await fetch(base + url + '/..%2fprivate.webp')).status, 404)
    assert.equal((await fetch(base + url + '/hls/480p/segment-0001.m4s')).status, 404)
  }
  assert.equal((await fetch(base + '/public/files/denied/preview' + part)).status, 404)
  assert.equal((await fetch(base + preview + 'broken' + part)).status, 404)
  file.checksum = 'b'
  assert.equal((await fetch(base + preview + '/media.json')).status, 404)
  file.checksum = 'a'
  replaced = true
  const missing = await fetch(base + preview + part, { redirect: 'manual' })
  assert.equal(missing.status, 404)
  assert.equal(missing.headers.get('location'), null)
  const pending = await fetch(base + preview + '/media.json')
  assert.equal((await pending.json() as { state: string }).state, 'pending')
  active = false
  for (const url of [preview, shared]) assert.equal((await fetch(base + url + part)).status, 404)
})
