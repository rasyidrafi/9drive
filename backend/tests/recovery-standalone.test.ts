import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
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
Object.assign(process.env, {
  DATABASE_URL: database ?? 'mysql://unused:unused@127.0.0.1:1/recovery_job_test',
  FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = await import('../src/config/prisma.js')
afterAll(async () => { await prisma.$disconnect() })

test.skipIf(!database)('standalone HTTPS recovery is pinned to its owner in external-only mode', async () => {
  const sharp = (await import('sharp')).default
  const { tokenHash } = await import('../src/modules/workers/runtime.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { enqueueRecoveryInTransaction } = await import('../src/modules/recovery/job.js')
  const root = await mkdtemp(join(tmpdir(), 'recovery-standalone-'))
  const coordinatorRoot = join(root, 'coordinator')
  const workerRoot = join(root, 'worker')
  const children: ChildProcess[] = []
  const owners: string[] = []
  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ace0' } }).png().toBuffer()
  const original = png.subarray(0, -12)
  const provider = createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    const start = range ? Number(range[1]) : 0
    const end = range?.[2] ? Math.min(Number(range[2]), original.length - 1) : original.length - 1
    const body = original.subarray(start, end + 1)
    res.writeHead(range ? 206 : 200, { 'content-length': body.length, 'content-type': 'application/octet-stream',
      etag: '"fixture"', ...(range ? { 'content-range': `bytes ${start}-${end}/${original.length}` } : {}) })
    res.end(req.method === 'HEAD' ? undefined : body)
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  try {
    const address = provider.address()
    assert.ok(address && typeof address !== 'string')
    assert.equal(await prisma.mediaRecoveryJob.count(), 0, 'requires an empty disposable database')
    await mkdir(coordinatorRoot, { mode: 0o700 })
    await mkdir(workerRoot, { mode: 0o700 })
    const cert = join(root, 'cert.pem')
    const key = join(root, 'key.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
      '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' })
    const token = randomUUID()
    const createFixture = async () => {
      const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
      owners.push(owner.id)
      const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
        providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
      await prisma.storageAccount.create({ data: { connectedAccountId: account.id } })
      await prisma.s3StorageConfig.create({ data: { userId: owner.id, connectedAccountId: account.id, name: 'Fixture',
        bucket: 'fixture', region: 'us-east-1', endpoint: `http://127.0.0.1:${address.port}`,
        accessKeyIdEncrypted: encryptText('unused'), secretAccessKeyEncrypted: encryptText('unused') } })
      const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
        providerFileId: randomUUID(), name: 'fixture.png', mimeType: 'image/png', sizeBytes: BigInt(original.length),
        contentSha256: createHash('sha256').update(original).digest('hex') } })
      await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
      return { owner, file }
    }
    const pinned = await createFixture()
    const other = await createFixture()
    const registered = await prisma.registeredWorker.create({ data: { userId: pinned.owner.id, name: 'fixture', status: 'active',
      grants: [], credentialHash: tokenHash(token), processingGrants: ['image.rendition'] } })
    const env = { ...process.env, MEDIA_RECOVERY_ENABLED: 'true', MEDIA_RECOVERY_PROFILES: 'png',
      MEDIA_RECOVERY_REMOTE_TASKS: 'image.recovery', WORKER_MODE: 'external-only' }
    const start = (entry: string, extra: Record<string, string>) => {
      const child = spawn(process.execPath, [entry], { env: { ...env, ...extra }, stdio: ['ignore', 'ignore', 'pipe'] })
      children.push(child)
      return child
    }
    const coordinator = start('src/recovery-coordinator.ts', { MEDIA_RECOVERY_DIRECTORY: coordinatorRoot,
      MEDIA_RECOVERY_REMOTE_WORKER_ID: registered.id, MEDIA_RECOVERY_TLS_CERT: cert, MEDIA_RECOVERY_TLS_KEY: key })
    const worker = start('src/recovery-remote-worker.ts', { MEDIA_RECOVERY_DIRECTORY: workerRoot,
      MEDIA_RECOVERY_REMOTE_TOKEN: token, MEDIA_RECOVERY_REMOTE_URL: 'https://127.0.0.1:9417', NODE_EXTRA_CA_CERTS: cert })
    const deadline = Date.now() + 60_000
    let job = await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: pinned.file.id } })
    while (job.status !== 'READY' && Date.now() < deadline) {
      assert.equal(coordinator.exitCode, null, 'coordinator exited')
      assert.equal(worker.exitCode, null, 'worker exited')
      await delay(250)
      job = await prisma.mediaRecoveryJob.findUniqueOrThrow({ where: { id: job.id } })
    }
    assert.equal(job.status, 'READY', `${job.stage}:${job.reasonCode}`)
    assert.equal(job.outcome, 'REPAIRED')
    assert.equal(job.outputMime, 'image/png')
    assert.ok(job.artifactKey)
    const artifact = await readFile(join(coordinatorRoot, 'recovery-artifacts-v1', job.artifactKey))
    assert.equal(job.outputDigest, createHash('sha256').update(artifact).digest('hex'))
    assert.deepEqual(await sharp(artifact).raw().toBuffer(), await sharp(png).raw().toBuffer())
    const untouched = await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: other.file.id } })
    assert.equal(untouched.status, 'QUEUED')
  } finally {
    for (const child of children) child.kill('SIGTERM')
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const timer = setTimeout(() => child.kill('SIGKILL'), 3_000)
      try { await once(child, 'exit') } finally { clearTimeout(timer) }
    }))
    provider.closeAllConnections()
    await new Promise<void>(resolve => provider.close(() => resolve()))
    for (const id of owners) await prisma.user.deleteMany({ where: { id } })
    await rm(root, { recursive: true, force: true })
  }
}, 75_000)
