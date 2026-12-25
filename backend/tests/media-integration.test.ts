import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { S3Client } from '@aws-sdk/client-s3'
import sharp from 'sharp'

// Run against an empty, migrated disposable database; the built-in can claim across owners.
test('worker protocol: MySQL, authenticated HTTP, external priority, image and video delivery', {
  skip: !process.env.MEDIA_TEST_DATABASE_URL && 'set MEDIA_TEST_DATABASE_URL to a disposable media_verify MySQL database',
}, async t => {
  const db = new URL(process.env.MEDIA_TEST_DATABASE_URL!)
  assert.equal(db.pathname, '/media_verify')
  assert.equal(db.hostname, '127.0.0.1')
  const dir = await mkdtemp(join(tmpdir(), 'media-system-'))
  const secret = randomBytes(32).toString('hex')
  Object.assign(process.env, { DATABASE_URL: db.href, FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: randomUUID(),
    TOKEN_ENCRYPTION_KEY: randomUUID(), MEDIA_WORKER_TOKEN: secret, MEDIA_OUTPUT_DIR: dir, AI_ENABLED: 'false' })
  const { prisma } = await import('../src/config/prisma.js')
  const { app } = await import('../src/app.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { signAccessToken } = await import('../src/utils/jwt.js')
  const { MediaWorkerClient } = await import('../src/modules/media-renderer/client.js')
  const { processMediaJob } = await import('../src/scripts/media-worker.js')
  const { enqueue } = await import('../src/modules/media/queue.js')
  const { MEDIA_FORMATS } = await import('../src/modules/media-renderer/renderer.js')
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const userId = randomUUID()
  t.after(async () => {
    server.close()
    await prisma.mediaPolicy.deleteMany({ where: { userId } })
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
    await rm(dir, { recursive: true, force: true })
  })
  assert.equal(await prisma.user.count(), 0, 'requires an empty test database')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const user = await prisma.user.create({ data: { id: userId, name: 'Media test', role: 'admin', email: 'test@example.invalid', passwordHash: 'unused' } })
  const session = await prisma.userSession.create({ data: { userId, refreshTokenHash: 'unused', expiresAt: new Date(Date.now() + 120_000) } })
  const auth = { Authorization: `Bearer ${signAccessToken({ sub: user.id, sid: session.id })}` }
  const account = await prisma.connectedAccount.create({ data: { userId, provider: 's3', providerAccountId: 'fixture', email: user.email, scopes: [] } })
  await prisma.s3StorageConfig.create({ data: { userId, connectedAccountId: account.id, name: 'Fixture', bucket: 'fixture', region: 'us-east-1',
    accessKeyIdEncrypted: encryptText('unused'), secretAccessKeyEncrypted: encryptText('unused') } })
  const sources = new Map([
    ['image/png', await sharp({ create: { width: 720, height: 360, channels: 3, background: 'red' } }).png().toBuffer()],
    ['video/mp4', execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','color=green:s=320x240:d=1','-c:v','libx264','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1'])],
  ])
  let reads = 0
  t.mock.method(S3Client.prototype, 'send', async ({ input }) => {
    reads++
    const bytes = sources.get(input.Key)!
    if (!input.Range) return { $metadata: { httpStatusCode: 200 }, Body: Readable.from([bytes]), ContentLength: bytes.length }
    const [start, end] = input.Range.slice(6).split('-').map(Number)
    const data = bytes.subarray(start, end + 1)
    return { $metadata: { httpStatusCode: 206 }, Body: Readable.from([data]), ContentLength: data.length,
      ContentRange: `bytes ${start}-${end}/${bytes.length}` }
  })
  const create = await fetch(`${base}/system/media/workers`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'External image', tasks: ['image.thumbnail'], maxConcurrency: 1 }) })
  assert.ok(create.ok, `registration ${create.status}`)
  const { token, worker } = await create.json()
  const workerUrl = `${base}/media-worker/v1`
  const builtin = new MediaWorkerClient(workerUrl, secret)
  const external = new MediaWorkerClient(workerUrl, token)
  const signal = AbortSignal.timeout(60_000)
  await builtin.heartbeat(MEDIA_FORMATS, signal)
  await external.heartbeat(['image/png'], signal)
  const { thumbnailVersion } = await import('../src/modules/media/version.js')
  let firstETag = ''
  for (const [mimeType, bytes] of sources) {
    const file = await prisma.file.create({ data: { userId, connectedAccountId: account.id, provider: 's3', providerFileId: mimeType,
      name: 'fixture', mimeType, sizeBytes: bytes.length } })
    await Promise.all([enqueue(file, 50), enqueue(file, 10)])
    assert.equal(await prisma.mediaJob.count({ where: { fileId: file.id } }), 1)
    const url = `${base}/files/${file.id}/thumbnail?v=${thumbnailVersion(file)}`
    assert.equal((await fetch(url)).status, 401)
    assert.equal((await fetch(url, { headers: auth })).status, 202)
    const image = mimeType === 'image/png'
    const client = image ? external : builtin
    assert.equal(await (image ? builtin : external).claim(signal), null)
    const job = await client.claim(signal)
    assert.ok(job, `claim ${mimeType}`)
    assert.equal(await client.claim(signal), null)
    await processMediaJob(client, job, signal)
    const row = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.equal(row.status, 'completed', `${mimeType}: ${row.errorCode}`)
    const before = reads
    const response = await fetch(url, { headers: auth })
    assert.equal(response.status, 200)
    const output = await sharp(Buffer.from(await response.arrayBuffer())).metadata()
    assert.equal(output.format, 'webp')
    assert.ok(output.width! <= 384 && output.height! <= 384)
    const etag = response.headers.get('etag')
    assert.ok(etag)
    if (image) firstETag = etag
    const headers = { ...auth, 'If-None-Match': etag }
    const renamed = await prisma.file.update({ where: { id: file.id }, data: { name: 'renamed', starred: true } })
    assert.equal(thumbnailVersion(renamed), thumbnailVersion(file))
    const warm = await fetch(url, { headers })
    assert.equal(warm.status, 304)
    assert.equal((await warm.arrayBuffer()).byteLength, 0)
    await prisma.file.update({ where: { id: file.id }, data: { status: 'deleted', deletedAt: new Date() } })
    assert.equal((await fetch(url, { headers })).status, 404)
    await prisma.file.update({ where: { id: file.id }, data: { status: 'active', deletedAt: null } })
    assert.equal((await fetch(url, { headers })).status, 304)
    assert.equal(await prisma.mediaJob.count({ where: { fileId: file.id } }), 1)
    assert.equal(reads, before)
    assert.ok(before > 0)
    await assert.rejects(client.renew(job, signal))
  }
  const overview = await fetch(`${base}/system/media/overview`, { headers: auth })
  assert.equal(overview.status, 200)
  const dashboard = await overview.json()
  assert.equal(dashboard.counts.completed, 2)
  assert.equal(dashboard.workers[0].online, true)
  assert.ok(dashboard.outputBytes > 0)
  assert.ok(!JSON.stringify(dashboard).includes(token))
  const photo = await prisma.file.findFirstOrThrow({ where: { userId, mimeType: 'image/png' } })
  const replacement = await prisma.file.update({ where: { id: photo.id }, data: { checksum: 'changed' } })
  const oldHeaders = { ...auth, 'If-None-Match': firstETag }
  const photoUrl = `${base}/files/${photo.id}/thumbnail?v=`
  assert.equal((await fetch(photoUrl + thumbnailVersion(photo), { headers: oldHeaders })).status, 409)
  await enqueue(replacement, 50)
  const race = await Promise.all([external.claim(signal), external.claim(signal)])
  assert.equal(race.filter(Boolean).length, 1)
  const lost = race.find(job => job !== null)!
  const pause = await fetch(`${base}/system/media/workers/${worker.id}`, { method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'paused' }) })
  assert.equal(pause.status, 204)
  await assert.rejects(external.renew(lost, signal))
  const fallback = await builtin.claim(signal)
  assert.equal(fallback?.id, lost.id)
  assert.notEqual(fallback?.lease, lost.lease)
  await processMediaJob(builtin, fallback!, signal)
  const completed = await prisma.mediaJob.findUniqueOrThrow({ where: { id: lost.id } })
  assert.equal(completed.status, 'completed')
  assert.equal(completed.workerId, 'builtin')
  // Even identical output bytes on a new source revision require a new validator.
  const currentUrl = photoUrl + thumbnailVersion(replacement)
  const changed = await fetch(currentUrl, { headers: oldHeaders })
  assert.equal(changed.status, 200)
  assert.notEqual(changed.headers.get('etag'), firstETag)
  await changed.arrayBuffer()
  await prisma.userSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } })
  const denied = await fetch(currentUrl, { headers: { ...auth, 'If-None-Match': '*' } })
  assert.equal(denied.status, 401)
  assert.match(denied.headers.get('cache-control') ?? '', /no-store/)
})
