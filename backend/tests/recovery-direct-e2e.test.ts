import { validFixturePresign } from './fixture-presign.js'
import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const database = process.env.RECOVERY_TEST_DATABASE_URL
if (database) {
  const url = new URL(database)
  assert.equal(url.protocol, 'mysql:')
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  assert.match(url.pathname, /^\/recovery_job_test\w*$/)
  assert.equal(url.search, '')
}
Object.assign(process.env, { DATABASE_URL: database ?? 'mysql://unused:unused@127.0.0.1:1/recovery_job_test',
  FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = await import('../src/config/prisma.js')
afterAll(async () => { await prisma.$disconnect() })
const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex')
const etag = (body: Buffer) => `"${createHash('md5').update(body).digest('hex')}"`

function wrapMovie(original: Buffer): Buffer {
  const movie = Buffer.from(original)
  const stts = movie.indexOf('stts') + 4
  assert.equal(movie.readUInt32BE(stts + 4), 1)
  assert.equal(movie.readUInt32BE(stts + 8), 932)
  const total = 51_829_551_774n
  const step = Number(total / 932n), remainder = Number(total % 932n)
  const extra = Buffer.alloc(8)
  extra.writeUInt32BE(remainder, 0); extra.writeUInt32BE(step + 1, 4)
  movie.writeUInt32BE(2, stts + 4); movie.writeUInt32BE(932 - remainder, stts + 8); movie.writeUInt32BE(step, stts + 12)
  const mdhd = movie.indexOf('mdhd') + 4
  assert.equal(movie.readUInt32BE(mdhd), 0)
  movie.writeUInt32BE(1_000_000_000, mdhd + 12); movie.writeUInt32BE(Number(total % (1n << 32n)), mdhd + 16)
  for (const [box, duration] of [['mvhd', 16], ['tkhd', 20], ['elst', 8]] as const) movie.writeUInt32BE(290, movie.indexOf(box) + 4 + duration)
  for (const box of ['trak', 'mdia', 'minf', 'stbl', 'stts']) {
    const pos = movie.indexOf(box) - 4
    movie.writeUInt32BE(movie.readUInt32BE(pos) + extra.length, pos)
  }
  movie.writeUInt32BE(2_458_974_315, movie.indexOf('moov') - 4)
  return Buffer.concat([movie.subarray(0, stts + 16), extra, movie.subarray(stts + 16)])
}

test.skipIf(!database)('direct S3 standalone worker repairs owner media without changing originals', async () => {
  const sharp = (await import('sharp')).default
  const { encryptText } = await import('../src/utils/crypto.js')
  const { tokenHash } = await import('../src/modules/workers/runtime.js')
  const { enqueueRecoveryInTransaction } = await import('../src/modules/recovery/job.js')
  const root = await mkdtemp(join(process.env.DIRECT_E2E_SCRATCH_PARENT ?? tmpdir(), 'recovery-direct-e2e-'))
  const scratch = join(root, 'worker')
  const children: ChildProcess[] = []
  const owners: string[] = []
  const missingEtags = new Set<string>()
  const objects = new Map<string, Buffer>()
  const metadata = new Map<string, Record<string, string>>()
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>()
  const requests: Array<{ method: string; key: string; signed: boolean }> = []
  let server: ReturnType<typeof createServer> | undefined
  try {
    assert.equal(await prisma.mediaRecoveryJob.count(), 0, 'requires an empty disposable database')
    await mkdir(scratch, { mode: 0o700 })
    const cert = join(root, 'cert.pem'), key = join(root, 'key.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
      '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'basicConstraints=critical,CA:TRUE'], { stdio: 'ignore' })
    server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'https://127.0.0.1')
        const objectKey = decodeURIComponent(url.pathname.replace(/^\/fixture\//, ''))
        const signed = Boolean(req.headers.authorization || url.searchParams.has('X-Amz-Signature'))
        requests.push({ method: req.method ?? '', key: objectKey, signed })
        if (!signed) return res.writeHead(403).end()
        if ((req.method === 'GET' && !url.searchParams.has('uploadId')) || req.method === 'PUT') {
          if (!url.searchParams.has('X-Amz-Signature') || req.headers.authorization) return res.writeHead(403).end()
        }
        if (url.searchParams.has('X-Amz-Signature') && !await validFixturePresign(req, url)) return res.writeHead(403).end()
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const body = Buffer.concat(chunks)
        const id = url.searchParams.get('uploadId')
        const part = url.searchParams.get('partNumber')
        const xml = (value: string) => res.writeHead(200, { 'content-type': 'application/xml' }).end(value)
        if (req.method === 'POST' && url.searchParams.has('uploads')) {
          metadata.set(objectKey, { 'content-type': String(req.headers['content-type']), 'x-amz-meta-sha256': String(req.headers['x-amz-meta-sha256']) })
          const uploadId = randomUUID(); uploads.set(uploadId, { key: objectKey, parts: new Map() })
          return xml(`<InitiateMultipartUploadResult><Bucket>fixture</Bucket><Key>${objectKey}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`)
        }
        if (!id && req.method === 'PUT' && objectKey.startsWith('.9drive-private/archives/')) {
          const checksum = createHash('sha256').update(body).digest('base64')
          if (req.headers['x-amz-checksum-sha256'] !== checksum || req.headers['if-none-match'] !== '*' || objects.has(objectKey)) return res.writeHead(412).end()
          objects.set(objectKey, body)
          metadata.set(objectKey, { 'content-type': 'application/zip', 'x-amz-checksum-sha256': checksum })
          return res.writeHead(200, { etag: etag(body) }).end()
        }
        if (id && req.method === 'PUT' && part) {
          const upload = uploads.get(id)
          if (!upload || upload.key !== objectKey) return res.writeHead(404).end()
          const checksum = req.headers['x-amz-checksum-sha256']
          if (checksum && checksum !== createHash('sha256').update(body).digest('base64')) return res.writeHead(400).end()
          upload.parts.set(Number(part), body)
          return res.writeHead(200, { etag: etag(body), 'x-amz-checksum-sha256': createHash('sha256').update(body).digest('base64') }).end()
        }
        if (id && req.method === 'GET') {
          const upload = uploads.get(id)
          if (!upload || upload.key !== objectKey) return res.writeHead(404).end()
          const parts = [...upload.parts].sort(([a], [b]) => a - b).map(([number, data]) => `<Part><PartNumber>${number}</PartNumber><ETag>${etag(data)}</ETag><Size>${data.length}</Size><ChecksumSHA256>${createHash('sha256').update(data).digest('base64')}</ChecksumSHA256></Part>`).join('')
          return xml(`<ListPartsResult><Bucket>fixture</Bucket><Key>${objectKey}</Key><UploadId>${id}</UploadId><IsTruncated>false</IsTruncated>${parts}</ListPartsResult>`)
        }
        if (id && req.method === 'POST') {
          const upload = uploads.get(id)
          if (!upload || upload.key !== objectKey) return res.writeHead(404).end()
          const result = Buffer.concat([...upload.parts].sort(([a], [b]) => a - b).map(([, data]) => data))
          objects.set(objectKey, result); uploads.delete(id)
          return xml(`<CompleteMultipartUploadResult><Bucket>fixture</Bucket><Key>${objectKey}</Key><ETag>${etag(result)}</ETag></CompleteMultipartUploadResult>`)
        }
        if (id && req.method === 'DELETE') { uploads.delete(id); return res.writeHead(204).end() }
        const data = objects.get(objectKey)
        if (!data) return res.writeHead(404).end()
        if (req.headers['if-match'] && req.headers['if-match'] !== etag(data)) return res.writeHead(412).end()
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
        const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1
        if (start > end) return res.writeHead(416).end()
        const payload = data.subarray(start, end + 1)
        res.writeHead(range ? 206 : 200, { ...(missingEtags.has(objectKey) ? {} : { etag: etag(data) }), 'content-length': payload.length, 'content-type': 'application/octet-stream', ...metadata.get(objectKey),
          ...(range ? { 'content-range': `bytes ${start}-${end}/${data.length}` } : {}) })
        return res.end(req.method === 'HEAD' ? undefined : payload)
      } catch { return res.writeHead(500).end() }
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address(); assert.ok(address && typeof address !== 'string')
    const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ace0' } }).png().toBuffer()
    const videoPath = join(root, 'video.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=18', '-frames:v', '932', '-c:v', 'libx264', '-threads', '1', '-bf', '0', '-pix_fmt', 'yuv420p', '-video_track_timescale', '18000', videoPath])
    const video = wrapMovie(await readFile(videoPath))
    const createOwner = async () => {
      const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } }); owners.push(owner.id)
      const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3', providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
      await prisma.storageAccount.create({ data: { connectedAccountId: account.id } })
      await prisma.s3StorageConfig.create({ data: { userId: owner.id, connectedAccountId: account.id, name: 'Fixture', bucket: 'fixture', region: 'us-east-1', endpoint: `https://127.0.0.1:${address.port}`, accessKeyIdEncrypted: encryptText('fixture'), secretAccessKeyEncrypted: encryptText('fixture') } })
      return { owner, account }
    }
    const pinned = await createOwner(), other = await createOwner()
    const fixture = async (target: typeof pinned, body: Buffer) => {
      const objectKey = randomUUID(); objects.set(objectKey, Buffer.from(body))
      const file = await prisma.file.create({ data: { userId: target.owner.id, connectedAccountId: target.account.id, provider: 's3', providerFileId: objectKey, name: 'fixture', mimeType: 'application/octet-stream', sizeBytes: BigInt(body.length), pendingSha256: sha(body), verifyAfter: new Date() } })
      await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
      return file
    }
    const header = Buffer.from('47494638396101000100800000000000ffffff', 'hex')
    const first = Buffer.from('21f904050a0000002c0000000001000100000202440100', 'hex')
    const second = Buffer.from('21f90409140000002c00000000010001000002024c0100', 'hex')
    const third = Buffer.from('21f9040d1e0000002c0000000001000100000202440100', 'hex')
    const prefix = Buffer.concat([header, first, second])
    const truncated = Buffer.concat([prefix, third.subarray(0, -3)])
    const jpeg = (await sharp(png).jpeg().toBuffer()).subarray(0, -2)
    const jpegFile = await fixture(pinned, jpeg), gifFile = await fixture(pinned, truncated)
    const pngFile = await fixture(pinned, png.subarray(0, -12)), videoFile = await fixture(pinned, video), otherFile = await fixture(other, png.subarray(0, -12))
    const { queueManual } = await import('../src/modules/compression/queue.js')
    const { decide } = await import('../src/modules/compression/publication.js')
    const { enqueueArchive, archiveArtifact, archiveSources } = await import('../src/modules/archive/metadata.js')
    const unsupported = await fixture(pinned, png)
    missingEtags.add(unsupported.providerFileId)
    await prisma.file.update({ where: { id: unsupported.id }, data: { name: 'etag.png' } })
    const userId = pinned.owner.id
    assert.equal((await queueManual({ userId, fileIds: [unsupported.id], folderIds: [], expectedMode: 'review' })).queued, 1)
    const failedArchive = await enqueueArchive(userId, [unsupported.id])
    const token = randomUUID()
    const worker = await prisma.registeredWorker.create({ data: { userId: pinned.owner.id, name: 'fixture', status: 'active', grants: [], credentialHash: tokenHash(token), processingGrants: ['image.rendition', 'video.rendition'] } })
    const env = { ...process.env, MEDIA_RECOVERY_ENABLED: 'true', MEDIA_RECOVERY_REMOTE_TASKS: 'image.recovery,video.recovery', WORKER_MODE: 'external-only', NODE_EXTRA_CA_CERTS: cert }
    const start = (entry: string, extra: Record<string, string>) => { const child = spawn(process.execPath, [entry], { env: { ...env, ...extra }, stdio: ['ignore', 'ignore', 'pipe'] }); children.push(child); return child }
    const coordinator = start('src/recovery-direct-coordinator.ts', { MEDIA_RECOVERY_REMOTE_WORKER_ID: worker.id, MEDIA_RECOVERY_TLS_CERT: cert, MEDIA_RECOVERY_TLS_KEY: key })
    const remote = start('src/recovery-direct-worker.ts', { MEDIA_RECOVERY_DIRECTORY: scratch, MEDIA_RECOVERY_REMOTE_TOKEN: token, MEDIA_RECOVERY_REMOTE_URL: 'https://127.0.0.1:9417' })
    for (const [file, input, mime] of [[pngFile, png.subarray(0, -12), 'image/png'], [videoFile, video, 'video/mp4'], [jpegFile, jpeg, 'image/jpeg'], [gifFile, truncated, 'image/gif']] as const) {
      const currentJob = () => prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: file.id, status: { not: 'SUPERSEDED' } } })
      let job = await currentJob()
      const deadline = Date.now() + 25_000
      while (job.status !== 'READY' && Date.now() < deadline) {
        assert.equal(coordinator.exitCode, null, 'coordinator exited'); assert.equal(remote.exitCode, null, 'worker exited')
        await delay(250); job = await currentJob()
      }
      assert.equal(job.status, 'READY', `${job.stage}:${job.reasonCode} ${requests.map(r => r.method).join(",")}`); assert.equal(job.outcome, mime === 'image/gif' ? 'PARTIAL' : 'REPAIRED'); assert.equal(job.outputMime, mime); assert.ok(job.artifactKey)
      assert.equal(job.detectedFormat, mime === 'video/mp4' ? 'bmff' : mime.slice('image/'.length))
      assert.equal(job.detectedMimeType, mime)
      const candidates = [...objects.entries()].filter(([key]) => key.includes(job.artifactKey as string))
      assert.equal(candidates.length, 1)
      const artifact = candidates[0]?.[1]; assert.ok(artifact); assert.equal(sha(artifact), job.outputDigest); assert.equal(BigInt(artifact.length), job.outputBytes)
      if (mime === 'image/png') assert.deepEqual(await sharp(artifact).raw().toBuffer(), await sharp(png).raw().toBuffer())
      else if (mime === 'image/jpeg') assert.deepEqual(artifact, Buffer.concat([jpeg, Buffer.from([0xff, 0xd9])]))
      else if (mime === 'image/gif') {
        assert.deepEqual(job.coverageSummary, { frames: 2, totalFrames: null, missingTail: true })
        assert.deepEqual(artifact, Buffer.concat([prefix, Buffer.from([0x3b])]))
      }
      else { const path = join(root, 'repaired.mp4'); await writeFile(path, artifact); execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-']) }
      assert.deepEqual(objects.get(file.providerFileId), input)
      const current = await prisma.file.findUniqueOrThrow({ where: { id: file.id } }); assert.equal(current.contentSha256, sha(input)); assert.equal(current.providerFileId, file.providerFileId)
      const { sourceVersion } = await import('../src/modules/media/version.js')
      assert.equal(job.sourceVersion, sourceVersion(current))
      assert.equal(await prisma.mediaRecoveryJob.count({ where: { fileId: file.id, status: 'READY' } }), 1)
    }
    assert.equal((await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: otherFile.id } })).status, 'WAITING_SOURCE')
    const failed = await prisma.compressionJob.findFirstOrThrow({ where: { fileId: unsupported.id } })
    assert.equal(failed.status, 'failed')
    assert.equal(failed.errorCode, 'DIRECT_STORAGE_UNSUPPORTED')
    assert.equal((await prisma.archiveJob.findUniqueOrThrow({ where: { id: failedArchive.id } })).status, 'unsupported')
    assert.equal((await prisma.file.findUniqueOrThrow({ where: { id: unsupported.id } })).verifyAfter, null)
    assert.equal(requests.filter(r => r.key === unsupported.providerFileId && r.method === 'GET').length, 0)
    missingEtags.clear()
    await decide({ userId, id: failed.id, action: 'retry' })
    const retryDeadline = Date.now() + 10_000
    while (!await prisma.file.count({ where: { id: unsupported.id, contentSha256: sha(png) } }) && Date.now() < retryDeadline) await delay(200)
    assert.equal((await prisma.file.findUniqueOrThrow({ where: { id: unsupported.id } })).contentSha256, sha(png))
    assert.equal((await prisma.compressionJob.findUniqueOrThrow({ where: { id: failed.id } })).status, 'queued')
    await assert.rejects(enqueueArchive(other.owner.id, [pngFile.id]))
    let archive = await enqueueArchive(pinned.owner.id, [pngFile.id, jpegFile.id])
    const until = Date.now() + 15000
    while (archive.status !== 'ready' && Date.now() < until) {
      await delay(250)
      archive = await prisma.archiveJob.findUniqueOrThrow({ where: { id: archive.id } })
    }
    assert.equal(archive.status, 'ready', `archive attempts: ${archive.attempts}`)
    const zip = objects.get(archiveArtifact(archive).key)
    assert.ok(zip)
    assert.equal(sha(zip), archive.digest)
    const archivePath = join(root, 'archive.zip')
    await writeFile(archivePath, zip)
    execFileSync('unzip', ['-t', archivePath])
    await prisma.file.update({ where: { id: pngFile.id }, data: { deletedAt: new Date() } })
    await assert.rejects(archiveSources(archive))
    await prisma.archiveJob.delete({ where: { id: archive.id } })
    assert.ok(requests.some(request => request.method === 'PUT' && request.signed), 'signed multipart upload')
    assert.ok(requests.some(request => request.method === 'GET' && request.signed), 'signed source read')
  } finally {
    for (const child of children) child.kill('SIGTERM')
    await Promise.all(children.map(async child => { if (child.exitCode !== null || child.signalCode !== null) return; const timer = setTimeout(() => child.kill('SIGKILL'), 3_000); try { await once(child, 'exit') } finally { clearTimeout(timer) } }))
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server?.close(() => resolve())) }
    for (const id of owners) await prisma.user.deleteMany({ where: { id } })
    await rm(root, { recursive: true, force: true })
  }
}, 260_000)
