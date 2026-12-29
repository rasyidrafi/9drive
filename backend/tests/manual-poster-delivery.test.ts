import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { randomUUID } from 'node:crypto'
import { receipt, verifiedHeads, signingFixture, assertStorageRedirect } from './artifact-delivery-fixture.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

test('preview and public manifests deliver the source-bound manual poster and reject stale or unauthorized URLs', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { issuePreview } = await import('../src/modules/renditions/session.js')
  const { artifactDirectory, renditionVersion } = await import('../src/modules/renditions/queue.js')
  const { sourceVersion, thumbnailVersion } = await import('../src/modules/media/version.js')
  const { fileRouter } = await import('../src/modules/files/file.routes.js')
  const { publicRouter } = await import('../src/modules/public/public.routes.js')
  const { hashToken } = await import('../src/utils/crypto.js')
  const { errorMiddleware } = await import('../src/middleware/error.middleware.js')

  const root = await mkdtemp(join(tmpdir(), 'manual-poster-'))
  const oldRoot = process.env.RENDITION_ROOT
  delete process.env.RENDITION_ROOT
  onTestFinished(async () => {
    if (oldRoot === undefined) delete process.env.RENDITION_ROOT
    else process.env.RENDITION_ROOT = oldRoot
    await rm(root, { recursive: true, force: true })
  })
  const replace = (obj: object, key: string, fn: Function) => {
    const old = Reflect.get(obj, key)
    Reflect.set(obj, key, fn)
    onTestFinished(() => { Reflect.set(obj, key, old) })
  }
  const file: any = {
    id: 'video', userId: 'owner', provider: 's3', connectedAccountId: 'account',
    providerFileId: 'object', checksum: 'original', sizeBytes: 10n,
    status: 'active', deletedAt: null, mimeType: 'video/mp4',
    thumbnailOverrideVersion: 'a'.repeat(64), thumbnailOverrideSource: null,
  }
  file.thumbnailOverrideSource = sourceVersion(file)
  const job = randomUUID()
  await verifiedHeads(() => ({ bytes: 256, mime: 'image/webp' }))
  const thumb = receipt(job, 'thumbnail.webp')
  const poster = receipt(job, 'poster.webp')
  let row: any = { fileId: file.id, version: file.thumbnailOverrideVersion, thumbnailReceipt: thumb, posterReceipt: poster }
  let access = true
  let share = true
  let onRead: (() => void) | undefined
  let onFence: (() => void) | undefined
  replace(prisma.s3StorageConfig, 'findFirstOrThrow', await signingFixture())
  replace(prisma.file, 'findFirst', async ({ where }: any) => {
    assert.equal(where.user.sessions.some.id, 'session')
    return access && file.status === 'active' && !file.deletedAt ? { ...file } : null
  })
  replace(prisma.file, 'findUnique', async ({ where }: any) => {
    onFence?.()
    return file.id === where.id && file.userId === where.userId && file.status === 'active' && !file.deletedAt ? { ...file } : null
  })
  replace(prisma.fileShare, 'findFirst', async ({ where }: any) =>
    share && where.tokenHash === hashToken('allowed') ? { file: { ...file } } : null)
  replace(prisma.thumbnailOverride, 'findUnique', async ({ where, select }: any) => {
    assert.equal(where.fileId, file.id)
    const snapshot = row?.version === where.version ? { ...row } : null
    assert.ok(select.posterReceipt && select.thumbnailReceipt)
    onRead?.()
    return snapshot
  })
  const app = express().use('/files', fileRouter).use('/public', publicRouter).use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(async () => { server.close(); await once(server, 'close') })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  const preview = issuePreview(file, 'session').path
  const shared = '/public/files/allowed/preview'
  const manifests = [preview, shared]
  const version = thumbnailVersion(file)
  const posterName = `manual-poster-${version}.webp`

  // The manual poster must be available even when the rendition worker and
  // its automatic poster do not exist at all.
  for (const url of manifests) {
    const response = await fetch(base + url + '/media.json', { headers: { 'If-None-Match': '*' } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.equal(response.headers.get('etag'), null)
    const manifest = await response.json() as any
    assert.equal(manifest.state, 'original')
    assert.equal(manifest.poster, posterName)
    await assertStorageRedirect(await fetch(base + url + '/' + manifest.poster,
      { redirect: 'manual', headers: { 'If-None-Match': '*' } }), poster.key)
  }
  await assertStorageRedirect(await fetch(base + shared + '/thumbnail',
    { redirect: 'manual', headers: { 'If-None-Match': '*' } }), thumb.key)

  // The automatic receipt must not bypass a manual selection.
  process.env.RENDITION_ROOT = root
  const dir = artifactDirectory(file)
  await mkdir(dir, { recursive: true })
  const automatic = receipt(randomUUID(), 'poster.webp')
  await writeFile(join(dir, 'poster.webp'), JSON.stringify(automatic))
  await writeFile(join(dir, '.manifest.json'), JSON.stringify({
    version: renditionVersion(file), state: 'ready', bytes: automatic.bytes, publishedAt: Date.now(), poster: 'poster.webp',
  }))
  for (const url of manifests) {
    assert.equal(((await (await fetch(base + url + '/media.json')).json()) as any).poster, posterName)
    assert.equal((await fetch(base + url + '/poster.webp')).status, 404)
  }

  const oldManualUrl = base + shared + '/' + posterName
  file.thumbnailOverrideVersion = 'b'.repeat(64)
  row = { ...row, version: file.thumbnailOverrideVersion }
  assert.equal((await fetch(oldManualUrl)).status, 409)
  const newName = `manual-poster-${thumbnailVersion(file)}.webp`
  assert.notEqual(newName, posterName)
  await assertStorageRedirect(await fetch(base + shared + '/' + newName, { redirect: 'manual' }), poster.key)
  row.version = 'c'.repeat(64)
  assert.equal((await fetch(base + shared + '/' + newName)).status, 409)
  row.version = file.thumbnailOverrideVersion

  // Recheck the source after reading the receipt and before issuing a URL.
  onRead = () => { file.thumbnailOverrideVersion = 'd'.repeat(64) }
  assert.equal((await fetch(base + shared + '/' + newName)).status, 409)
  file.thumbnailOverrideVersion = row.version
  onRead = () => { file.status = 'deleted' }
  assert.equal((await fetch(base + shared + '/' + newName)).status, 404)
  file.status = 'active'
  onRead = undefined
  onFence = () => { file.thumbnailOverrideVersion = 'e'.repeat(64) }
  assert.equal((await fetch(base + shared + '/media.json')).status, 409)
  file.thumbnailOverrideVersion = row.version
  onFence = undefined

  share = false
  assert.equal((await fetch(base + shared + '/' + newName)).status, 404)
  share = true
  access = false
  assert.equal((await fetch(base + preview + '/' + newName)).status, 404)
  access = true
  assert.equal((await fetch(base + '/public/files/denied/preview/' + newName)).status, 404)

  // Restore the automatic output; both the old manual URL and its identity
  // stop working, while the known automatic poster can be used again.
  file.thumbnailOverrideVersion = null
  file.thumbnailOverrideSource = null
  assert.equal((await fetch(base + shared + '/' + newName)).status, 409)
  assert.equal(((await (await fetch(base + shared + '/media.json')).json()) as any).poster, 'poster.webp')
  await assertStorageRedirect(await fetch(base + shared + '/poster.webp', { redirect: 'manual' }), automatic.key)

  file.thumbnailOverrideVersion = row.version
  file.thumbnailOverrideSource = sourceVersion(file)
  file.checksum = 'replacement'
  delete process.env.RENDITION_ROOT
  assert.equal((await fetch(base + preview + '/' + newName)).status, 404)
  assert.equal((await fetch(base + shared + '/' + newName)).status, 409)
  assert.equal(((await (await fetch(base + shared + '/media.json')).json()) as any).poster, undefined)
})
