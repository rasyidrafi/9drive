import { queueMismatchedUpload } from './direct-release-integrity.js'
import { chunkSize } from '../src/modules/compression/policy.js'
import { validFixturePresign } from './fixture-presign.js'
import { verifyReleaseDelivery } from './direct-release-delivery.js'
import { queueFromBrowser, serveRelease, verifyBrowserThumbnails } from './direct-release-browser.js'
import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpsRequest } from 'node:https'
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const database = process.env.RECOVERY_TEST_DATABASE_URL
if (database) { const url = new URL(database); assert.equal(url.hostname, '127.0.0.1'); assert.match(url.pathname, /^\/recovery_job_test\w*$/) }
Object.assign(process.env, { DATABASE_URL: database ?? 'mysql://unused:unused@127.0.0.1:1/recovery_job_test', FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4), AI_ENABLED: 'false', MEDIA_RECOVERY_ENFORCE_RESTRICTIONS: 'true', TRUSTED_COMPRESSION_WORKER_ID: 'a7f302ce-0704-4cd9-b9a7-2729f102745e' })
const { prisma } = await import('../src/config/prisma.js')
afterAll(async () => { await prisma.$disconnect() })
const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex')
const etag = (body: Buffer) => `"${createHash('md5').update(body).digest('hex')}"`

async function multipartVideo(root: string) {
  const name = 'multipart.mp4'
  const path = join(root, name)
  // WHY: The compressed video itself must span multiple worker PUTs.
  execFileSync('ffmpeg', ['-v', 'error', '-filter_threads', '1', '-f', 'lavfi', '-i',
    'testsrc2=size=512x320:rate=24,noise=alls=100:allf=t:all_seed=3', '-frames:v', '252', '-c:v', 'libx264',
    '-preset', 'ultrafast', '-crf', '9', '-threads', '1', '-bf', '0', '-pix_fmt', 'yuv420p', path])
  return { name, mime: 'video/mp4', path, body: await readFile(path), result: 'healthy' } as const
}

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


test.skipIf(!database)('browser upload and external compressor publish through direct S3', async () => {
  const sharp = (await import('sharp')).default
  const { encryptText } = await import('../src/utils/crypto.js')
  const { signAccessToken } = await import('../src/utils/jwt.js')
  const root = await mkdtemp(join(process.env.DIRECT_E2E_SCRATCH_PARENT ?? tmpdir(), 'direct-compression-e2e-'))
  const scratch = join(root, 'worker')
  const release = process.env.CONTROL_RELEASE_DIR
  const workers = process.env.EXTERNAL_WORKERS_DIR
  const runtime = release ? join(release, 'bin/bun') : process.execPath
  const controlDir = release ? join(release, 'backend') : process.cwd()
  let ui: Awaited<ReturnType<typeof serveRelease>> | undefined
  const objects = new Map<string, Buffer>()
  const metadata = new Map<string, Record<string, string>>()
  const omitChecksums = process.env.DIRECT_E2E_OMIT_CHECKSUMS === '1'
  const datedSources = process.env.DIRECT_E2E_DATED_SOURCES === '1'
  const datedKeys = new Set<string>()
  const datedReads = new Set<string>()
  const lastModified = new Date('2025-01-01T00:00:00Z').toUTCString()
  const lostReplies = new Set<string>()
  const verifiedKeys = new Set<string>()
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>()
  const outputs: Buffer[] = []
  const requests: Array<{ method: string; key: string; signed: boolean }> = []
  const api: Array<{ path: string; method: string; requestType: string; responseType: string; request: Buffer; response: Buffer }> = []
  let server: ReturnType<typeof createServer> | undefined
  let http: ReturnType<typeof createHttpServer> | undefined
  let proxy: ReturnType<typeof createServer> | undefined
  let ownerId: string | undefined
  const children: ChildProcess[] = []
  try {
    assert.equal(await prisma.user.count(), 0, 'requires empty disposable database')
    await mkdir(scratch, { mode: 0o700 })
    const cert = process.env.DIRECT_COMPRESSION_E2E_CERT!, key = process.env.DIRECT_COMPRESSION_E2E_KEY!
    server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
      try {
        if (ui && req.headers.origin === ui.origin) {
          res.setHeader('Access-Control-Allow-Origin', ui.origin)
          res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, PUT')
          res.setHeader('Access-Control-Allow-Headers', 'content-type, x-amz-checksum-sha256, if-match')
          res.setHeader('Access-Control-Expose-Headers', 'ETag, x-amz-checksum-sha256')
          if (req.method === 'OPTIONS') return res.writeHead(204).end()
        }
        const url = new URL(req.url ?? '/', 'https://127.0.0.1')
        const objectKey = decodeURIComponent(url.pathname.replace(/^\/fixture\//, ''))
        const signed = Boolean(req.headers.authorization || url.searchParams.has('X-Amz-Signature'))
        requests.push({ method: req.method ?? '', key: objectKey, signed })
        if (!signed) return res.writeHead(403).end()
        if ((req.method === 'GET' && !url.searchParams.has('uploadId') && !url.searchParams.has('versioning')) || req.method === 'PUT') {
          if (!url.searchParams.has('X-Amz-Signature') || req.headers.authorization || req.headers.cookie || req.headers.referer ||
              Object.keys(req.headers).some(name => name.includes('lease') || name.includes('worker-token'))) return res.writeHead(403).end()
        }
        if (url.searchParams.has('X-Amz-Signature') && !await validFixturePresign(req, url)) return res.writeHead(403).end()
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const body = Buffer.concat(chunks)
        const id = url.searchParams.get('uploadId')
        const part = url.searchParams.get('partNumber')
        const xml = (value: string) => res.writeHead(200, { 'content-type': 'application/xml' }).end(value)
        if (req.method === 'GET' && url.searchParams.has('versioning')) return xml('<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>')
        if (req.method === 'POST' && url.searchParams.has('uploads')) {
          if (datedSources && req.headers['x-amz-meta-9drive-upload-session']) datedKeys.add(objectKey)
          metadata.set(objectKey, { 'content-type': String(req.headers['content-type']), 'x-amz-meta-sha256': String(req.headers['x-amz-meta-sha256']) })
          const uploadId = randomUUID(); uploads.set(uploadId, { key: objectKey, parts: new Map() })
          return xml(`<InitiateMultipartUploadResult><Bucket>fixture</Bucket><Key>${objectKey}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`)
        }
        if (!id && req.method === 'PUT' && /^\.9drive-private\/(archives|processing|thumb)\//.test(objectKey)) {
          const checksum = createHash('sha256').update(body).digest('base64')
          if (req.headers['x-amz-checksum-sha256'] !== checksum || req.headers['if-none-match'] !== '*' || objects.has(objectKey)) return res.writeHead(412).end()
          objects.set(objectKey, body)
          metadata.set(objectKey, { 'content-type': String(req.headers['content-type']),
            ...(!omitChecksums && { 'x-amz-checksum-sha256': checksum }) })
          // Model a committed write whose success reply was lost. Its conditional retry sees 412.
          const namespace = objectKey.split('/')[1]
          if (omitChecksums && !lostReplies.has(namespace)) {
            lostReplies.add(namespace)
            return res.writeHead(412).end()
          }
          return res.writeHead(200, { etag: etag(body) }).end()
        }
        if (id && req.method === 'PUT' && part) {
          const upload = uploads.get(id)
          if (!upload || upload.key !== objectKey) return res.writeHead(404).end()
          const checksum = req.headers['x-amz-checksum-sha256']
          if (checksum && checksum !== createHash('sha256').update(body).digest('base64')) return res.writeHead(400).end()
          upload.parts.set(Number(part), body)
          return res.writeHead(200, { etag: etag(body), ...(!omitChecksums && { 'x-amz-checksum-sha256': createHash('sha256').update(body).digest('base64') }) }).end()
        }
        if (id && req.method === 'GET') {
          const upload = uploads.get(id)
          if (!upload || upload.key !== objectKey) return res.writeHead(404).end()
          const parts = [...upload.parts].sort(([a], [b]) => a - b).map(([number, data]) => `<Part><PartNumber>${number}</PartNumber><ETag>${etag(data)}</ETag><Size>${data.length}</Size>${omitChecksums ? '' : '<ChecksumSHA256>' + createHash('sha256').update(data).digest('base64') + '</ChecksumSHA256>'}</Part>`).join('')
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
        const dated = datedKeys.has(objectKey)
        if (req.headers['if-unmodified-since']) {
          if (!dated || req.headers['if-unmodified-since'] !== lastModified ||
            !url.searchParams.get('X-Amz-SignedHeaders')?.split(';').includes('if-unmodified-since')) return res.writeHead(412).end()
          datedReads.add(objectKey)
        }
        if (req.headers['if-match'] && (dated || req.headers['if-match'] !== etag(data))) return res.writeHead(412).end()
        if (req.method === 'DELETE') {
          if (dated && (req.headers['x-amz-if-match-last-modified-time'] !== lastModified ||
            req.headers['x-amz-if-match-size'] !== String(data.length))) return res.writeHead(412).end()
          objects.delete(objectKey)
          return res.writeHead(204).end()
        }
        if (req.method === 'GET' && req.headers['if-match'] === etag(data) &&
          url.searchParams.get('X-Amz-SignedHeaders')?.split(';').includes('if-match')) verifiedKeys.add(objectKey)
        if (req.method === 'GET' && req.headers.range && objectKey.startsWith('.9drive-private/recovery-v1/')) {
          const headers = url.searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []
          if (!headers.includes('range') || !headers.includes('if-match') || req.headers['if-match'] !== etag(data)) return res.writeHead(403).end()
        }
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
        const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1
        if (start > end) return res.writeHead(416).end()
        const payload = data.subarray(start, end + 1)
        res.writeHead(range && !(omitChecksums && (req.headers['if-match'] || req.headers['if-unmodified-since'])) ? 206 : 200, {
          ...(dated ? { etag: '""', 'last-modified': lastModified } : { etag: etag(data) }), 'content-length': payload.length, 'content-type': 'application/octet-stream', ...metadata.get(objectKey),
          ...(range ? { 'content-range': `bytes ${start}-${end}/${data.length}` } : {}) })
        return res.end(req.method === 'HEAD' ? undefined : payload)
      } catch { return res.writeHead(500).end() }
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address(); assert.ok(address && typeof address !== 'string')
    const observe = (req: IncomingMessage, res: ServerResponse) => {
      const inbound: Buffer[] = [], outbound: Buffer[] = []
      const entry = { path: req.url ?? '', method: req.method ?? '', requestType: String(req.headers['content-type'] ?? ''), responseType: '', request: Buffer.alloc(0), response: Buffer.alloc(0) }
      api.push(entry)
      req.on('data', chunk => inbound.push(Buffer.from(chunk)))
      const write = res.write, end = res.end
      res.write = function (this: ServerResponse, chunk: unknown, ...args: unknown[]) {
        if (typeof chunk === 'string' || Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) outbound.push(Buffer.from(chunk))
        return Reflect.apply(write, this, [chunk, ...args])
      } as typeof res.write
      res.end = function (this: ServerResponse, chunk?: unknown, ...args: unknown[]) {
        if (typeof chunk === 'string' || Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) outbound.push(Buffer.from(chunk))
        return Reflect.apply(end, this, [chunk, ...args])
      } as typeof res.end
      res.on('finish', () => { entry.responseType = String(res.getHeader('content-type') ?? ''); entry.request = Buffer.concat(inbound); entry.response = Buffer.concat(outbound) })
    }
    const coordinatorProbe = createNetServer().listen(0, '127.0.0.1'); await once(coordinatorProbe, 'listening')
    const coordinatorAddress = coordinatorProbe.address(); assert.ok(coordinatorAddress && typeof coordinatorAddress !== 'string')
    const coordinatorPort = coordinatorAddress.port
    await new Promise<void>(resolve => coordinatorProbe.close(() => resolve()))
    const onoProbe = createNetServer().listen(0, '127.0.0.1'); await once(onoProbe, 'listening')
    const onoAddress = onoProbe.address(); assert.ok(onoAddress && typeof onoAddress !== 'string')
    const onoPort = onoAddress.port
    await new Promise<void>(resolve => onoProbe.close(() => resolve()))
    http = createHttpServer((req, res) => {
      observe(req, res)
      const upstream = httpRequest({ hostname: '127.0.0.1', port: onoPort, path: req.url, method: req.method, headers: req.headers }, response => {
        res.writeHead(response.statusCode ?? 502, response.headers); response.pipe(res)
      })
      upstream.on('error', () => res.writeHead(502).end())
      req.pipe(upstream)
    }).listen(0, '127.0.0.1')
    await once(http, 'listening')
    const httpAddress = http.address(); assert.ok(httpAddress && typeof httpAddress !== 'string')
    const base = `http://127.0.0.1:${httpAddress.port}`
    if (release) ui = await serveRelease(join(release, 'frontend'), httpAddress.port)
    const controlEnv = { ...process.env, RENDITION_ROOT: join(root, 'receipts'), RENDITION_STORYBOARD: 'true', RENDITION_POLL_MS: '200',
      RENDITION_RETRY_BASE_MS: '1000', FRONTEND_URL: ui?.origin ?? 'http://localhost', APP_HOST: '127.0.0.1', APP_PORT: String(onoPort), MEDIA_RECOVERY_REMOTE_WORKER_ID: 'a7f302ce-0704-4cd9-b9a7-2729f102745e', MEDIA_RECOVERY_REMOTE_TASKS: 'image.recovery,video.recovery', MEDIA_RECOVERY_COORDINATOR_PORT: String(coordinatorPort), MEDIA_RECOVERY_TLS_CERT: cert, MEDIA_RECOVERY_TLS_KEY: key, MEDIA_RECOVERY_ENABLED: 'true' }
    const ono = spawn(runtime, ['src/server.ts'], { cwd: controlDir, env: controlEnv, stdio: ['ignore', 'ignore', 'pipe'] })
    children.push(ono)
    let onoReady = false
    for (let i = 0; i < 100 && !onoReady; i++) {
      assert.equal(ono.exitCode, null, 'Ono exited')
      try { const response = await fetch(`http://127.0.0.1:${onoPort}/health`); await response.body?.cancel(); onoReady = response.ok } catch { await delay(100) }
    }
    assert.ok(onoReady, 'Ono did not start')
    const rejected = await fetch('http://127.0.0.1:' + onoPort + '/uploads', { method: 'POST',
      headers: { 'content-type': 'application/octet-stream' }, body: 'invalid' })
    assert.equal(rejected.status, 415)
    const password = randomUUID()
    const { hashPassword } = await import('../src/utils/password.js')
    const owner = await prisma.user.create({ data: { name: 'fixture', email: `${randomUUID()}@example.test`, passwordHash: await hashPassword(password) } }); ownerId = owner.id
    const session = await prisma.userSession.create({ data: { userId: owner.id, refreshTokenHash: 'unused', expiresAt: new Date(Date.now() + 600_000) } })
    const auth = signAccessToken({ sub: owner.id, sid: session.id })
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3', providerAccountId: randomUUID(), email: owner.email, scopes: [] } })
    await prisma.storageAccount.create({ data: { connectedAccountId: account.id } })
    await prisma.s3StorageConfig.create({ data: { userId: owner.id, connectedAccountId: account.id, name: 'fixture', bucket: 'fixture', region: 'us-east-1', endpoint: `https://127.0.0.1:${address.port}`, accessKeyIdEncrypted: encryptText('fixture'), secretAccessKeyEncrypted: encryptText('fixture') } })
    const call = async (path: string, body: unknown, method = 'POST') => {
      const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const text = await res.text()
      assert.ok(res.ok, `${path}: HTTP ${res.status}: ${text.slice(0, 250)}`)
      return text ? JSON.parse(text) : null
    }
    const { tokenHash } = await import('../src/modules/workers/runtime.js')
    const token = randomUUID() + randomUUID()
    await prisma.registeredWorker.create({ data: { id: 'a7f302ce-0704-4cd9-b9a7-2729f102745e', userId: owner.id, name: 'fixture', status: 'active', grants: [], credentialHash: tokenHash(token), compressionGrants: ['image.compress', 'video.compress'], processingGrants: ['image.rendition', 'video.rendition', 'video.frame'] } })
    await call('/compression/policy', { automatic: false, imageMiB: 5, videoMiB: 100, mode: 'replace', confirmDeleteOriginal: true }, 'PATCH')
    const png = await sharp({ create: { width: 1792, height: 256, channels: 3, background: '#b06432' } }).png({ compressionLevel: 0 }).toBuffer()
    const lossless = process.env.DIRECT_COMPRESSION_E2E_LOSSLESS === '1'
    const moviePath = join(root, 'source.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=18', '-frames:v', '932', '-c:v', 'libx264', '-crf', lossless ? '0' : '10', '-threads', '1', '-bf', '0', '-pix_fmt', 'yuv420p', '-video_track_timescale', '18000', moviePath])
    const movie = await readFile(moviePath)
    if (lossless) assert.equal(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=profile', '-of', 'default=noprint_wrappers=1:nokey=1', moviePath], { encoding: 'utf8' }).trim(), 'High 4:4:4 Predictive')
    const large = ui && process.env.DIRECT_E2E_MULTIPART === '1' ? await multipartVideo(root) : undefined
    const cases = lossless ? [
      { name: 'lossless-repairable.mp4', mime: 'video/mp4', body: wrapMovie(movie), result: 'repaired' },
    ] as const : [
      { name: 'healthy.png', mime: 'image/png', body: png, result: 'healthy' },
      { name: 'repairable.png', mime: 'application/octet-stream', body: png.subarray(0, -12), result: 'repaired' },
      { name: 'irreparable.png', mime: 'image/png', body: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), result: 'irreparable' },
      { name: 'healthy.mp4', mime: 'video/mp4', body: movie, result: 'healthy' },
      { name: 'repairable.mp4', mime: 'image/jpeg', body: wrapMovie(movie), result: 'repaired' },
      { name: 'irreparable.mp4', mime: 'application/octet-stream', body: Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex'), result: 'irreparable' },
      ...(large ? [large] : []),
    ] as const
    const uploadAndQueue = async (fixture: typeof cases[number]) => {
      const init = await call('/uploads/resumable/init', { fileName: fixture.name, mimeType: fixture.mime, sizeBytes: String(fixture.body.length), sha256: sha(fixture.body), allowDuplicate: true, targetAccountId: account.id })
      const part = { offset: 0, bytes: fixture.body.length, sha256: sha(fixture.body) }
      const ticket = await call(`/uploads/resumable/part/${init.sessionId}`, part)
      assert.equal(new URL(ticket.url).protocol, 'https:')
      const put = await fetch(ticket.url, { method: 'PUT', headers: ticket.headers, body: new Uint8Array(fixture.body) })
      assert.ok(put.ok, `${fixture.name} direct PUT ${put.status}`)
      const uploaded = await call(`/uploads/resumable/ack/${init.sessionId}`, part)
      assert.equal(uploaded.status, 'completed')
      const file = await prisma.file.findUniqueOrThrow({ where: { id: init.sessionId } })
      assert.deepEqual(objects.get(file.providerFileId), fixture.body)
      const expectedMode = fixture.name === 'repairable.mp4' ? 'review' : 'replace'
      await call('/compression/policy', { automatic: false, imageMiB: 5, videoMiB: 100, mode: expectedMode, ...(expectedMode === 'replace' ? { confirmDeleteOriginal: true } : {}) }, 'PATCH')
      const queued = await call('/compression/jobs', { fileIds: [file.id], folderIds: [], expectedMode })
      assert.equal(queued.queued, 1, fixture.name)
      return file
    }
    const workerEnv = { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert, TMPDIR: scratch, HOME: scratch, WORKER_MODE: 'external-only' }
    if (ui) {
      assert.ok(workers)
      await queueFromBrowser({ origin: ui.origin, email: owner.email, password, cases, storageOrigin: 'https://127.0.0.1:' + address.port })
      assert.equal(await prisma.compressionJob.count({ where: { status: 'queued' } }), cases.length)
    }
    const checkIntegrity = ui && !lossless ? await queueMismatchedUpload({ accountId: account.id, auth, base, call, png, prisma }) : undefined
    const coordinator = spawn(runtime, ['src/recovery-direct-coordinator.ts'], { cwd: controlDir, env: controlEnv, stdio: ['ignore', 'ignore', 'pipe'] })
    children.push(coordinator)
    const directCoordinatorUrl = `https://127.0.0.1:${coordinatorPort}`
    let coordinatorReady = false
    for (let i = 0; i < 100 && !coordinatorReady; i++) {
      assert.equal(coordinator.exitCode, null, 'verification coordinator exited')
      try { const response = await fetch(directCoordinatorUrl + '/verification/claim', { method: 'POST' }); await response.body?.cancel(); coordinatorReady = true } catch { await delay(100) }
    }
    assert.ok(coordinatorReady, 'verification coordinator did not start')
    proxy = createServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
      observe(req, res)
      const upstream = httpsRequest({ hostname: '127.0.0.1', port: coordinatorPort, path: req.url, method: req.method, headers: req.headers }, response => {
        res.writeHead(response.statusCode ?? 502, response.headers); response.pipe(res)
      })
      upstream.on('error', () => res.writeHead(502).end())
      req.pipe(upstream)
    }).listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    const proxyAddress = proxy.address(); assert.ok(proxyAddress && typeof proxyAddress !== 'string')
    const coordinatorUrl = `https://127.0.0.1:${proxyAddress.port}`
    if (ui && workers) {
      const recoveryScratch = join(root, 'recovery')
      await mkdir(recoveryScratch, { mode: 0o700 })
      children.push(spawn(runtime, ['src/recovery-direct-worker.ts'], { cwd: join(workers, 'recovery-direct'),
        env: { ...workerEnv, MEDIA_RECOVERY_REMOTE_TOKEN: token, MEDIA_RECOVERY_REMOTE_URL: coordinatorUrl, MEDIA_RECOVERY_DIRECTORY: recoveryScratch },
        stdio: ['ignore', 'ignore', 'pipe'] }))
      children.push(spawn(runtime, ['src/scripts/compression-worker.ts'], { cwd: join(workers, 'compression'),
        env: { ...workerEnv, COMPRESSION_API_URL: base + '/worker/v2/compression', COMPRESSION_WORKER_TOKEN: token, COMPRESSION_VIDEO_ENABLED: 'true', COMPRESSION_CONCURRENCY: '1', VIDEO_ENCODER: process.env.FIXTURE_ENCODER ?? 'libx264', VIDEO_THREADS: '2' },
        stdio: ['ignore', 'ignore', 'pipe'] }))
    }
    for (const fixture of cases) {
      const file = ui ? await prisma.file.findFirstOrThrow({ where: { userId: owner.id, name: fixture.name } }) : await uploadAndQueue(fixture)
      let stderr = ''
      if (!ui) assert.deepEqual(objects.get(file.providerFileId), fixture.body, `${fixture.name} original must exist before compression`)
      if (ui) {
        const deadline = Date.now() + 60_000
        for (;;) {
          for (const child of children) assert.equal(child.exitCode, null, 'Release process exited: ' + child.spawnargs[1])
          const state = await prisma.compressionJob.findFirstOrThrow({ where: { fileId: file.id } })
          if (!['queued', 'leased', 'validating', 'processing', 'uploading'].includes(state.status)) break
          assert.ok(Date.now() < deadline, fixture.name + ' stuck in ' + state.status + ' / ' + state.errorCode)
          await delay(250)
        }
      } else {
        const child = spawn(process.execPath, ['tests/direct-compression-e2e-worker.ts'], { env: { ...workerEnv, DIRECT_COMPRESSION_E2E_API: base + '/worker/v2/compression', DIRECT_COMPRESSION_E2E_TOKEN: token, DIRECT_COMPRESSION_E2E_SCRATCH: scratch, DIRECT_COMPRESSION_E2E_VERIFY: coordinatorUrl }, stdio: ['ignore', 'ignore', 'pipe'] })
        children.push(child)
        child.stderr?.on('data', chunk => { stderr += String(chunk) })
        const [code] = await once(child, 'exit')
        assert.equal(code, 0, `${fixture.name} worker failed: ${stderr.slice(0, 1000)}`)
      }
      let job = await prisma.compressionJob.findFirstOrThrow({ where: { fileId: file.id } })
      if (fixture.result === 'irreparable') {
        assert.deepEqual(objects.get(file.providerFileId), fixture.body, `${fixture.name} original changed`)
        console.log(`irreparable ${fixture.mime}: ${job.status}/${job.errorCode}`)
        assert.equal(job.status, 'failed', fixture.name)
        assert.equal(job.errorCode, 'RECOVERY_EXHAUSTED', fixture.name)
        assert.equal(job.objectId, null)
        continue
      }
      if (!ui && fixture.name === 'repairable.mp4') {
        assert.equal(job.status, 'review', `${fixture.name}: ${job.status} ${job.errorCode}`)
        assert.deepEqual(objects.get(file.providerFileId), fixture.body, 'original must remain until explicit approval')
        await call(`/compression/jobs/${job.id}/replace`, {})
      }
      const publicationDeadline = Date.now() + 45_000
      while (job.status !== 'completed') {
        assert.ok(Date.now() < publicationDeadline, `${fixture.name}: ${job.status} ${job.errorCode} ${stderr}`)
        await delay(250)
        job = await prisma.compressionJob.findUniqueOrThrow({ where: { id: job.id } })
      }
      assert.ok(job.objectId && job.sha256 && job.outputBytes)
      const output = objects.get(job.objectId); assert.ok(output, `${fixture.name} missing output`)
      outputs.push(output)
      assert.equal(sha(output), job.sha256)
      assert.equal(BigInt(output.length), job.outputBytes)
      if (fixture === large) {
        const puts = requests.filter(request => request.method === 'PUT' && request.key === job.objectId && request.signed)
        assert.ok(output.length > chunkSize)
        assert.equal(puts.length, Math.ceil(output.length / chunkSize))
        console.log('Verified multipart video output', output.length, 'bytes in', puts.length, 'signed PUTs')
      }
      assert.ok(job.workerProof)
      const proof = api.find(entry => entry.path === `/worker/v2/compression/jobs/${job.id}/complete`)
      assert.ok(proof, `${fixture.name} has no worker completion proof`)
      const attestation = JSON.parse(proof.request.toString())
      assert.equal(attestation.repaired, fixture.result === 'repaired', `${fixture.name} recovery attestation`)
      assert.equal(attestation.sourceDigest, sha(fixture.body))
      assert.equal(attestation.outputDigest, sha(output))
      assert.equal(attestation.normalized, true)
      const current = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
      assert.equal(current.providerFileId, job.objectId)
      assert.equal(current.contentSha256, job.sha256)
      assert.equal(current.mimeType, job.outputMime)
      const expectedType = fixture.name.endsWith('.png') ? 'image/png' : 'video/mp4'
      assert.equal(job.mimeType, expectedType)
      if (expectedType.startsWith('image/')) assert.equal((await sharp(output).metadata()).width, 1792)
      else { const out = join(root, 'output.mp4'); await writeFile(out, output); execFileSync('ffmpeg', ['-v', 'error', '-threads', '1', '-filter_threads', '1', '-i', out, '-threads', '1', '-f', 'null', '-']) }
      const retirementDeadline = Date.now() + 45_000
      while (objects.has(file.providerFileId)) {
        assert.ok(Date.now() < retirementDeadline, `${fixture.name} original was not retired`)
        await delay(250)
      }
    }
    await checkIntegrity?.()
    if (datedSources) {
      assert.ok(datedReads.size >= cases.length)
      for (const key of datedKeys) if (objects.has(key)) assert.ok(datedReads.has(key))
      console.log('Dated S3 sources verified on external workers')
    }
    if (ui && workers && !lossless) {
      await verifyReleaseDelivery({ runtime, controlDir, workers, workerEnv, controlEnv, children, base, auth, call, token,
        root, prisma, ownerId: owner.id, accountId: account.id, png, movie, outputs, storage: 'https://127.0.0.1:' + address.port })
      await verifyBrowserThumbnails({ origin: ui.origin, email: owner.email, password, storageOrigin: 'https://127.0.0.1:' + address.port,
        requests, batches: () => api.filter(entry => entry.path === '/files/batch/thumbnails').length })
      if (omitChecksums) {
        for (const namespace of ['thumb', 'archives', 'processing']) {
          assert.ok(lostReplies.has(namespace))
          assert.ok([...verifiedKeys].some(key => key.startsWith(`.9drive-private/${namespace}/`)), 'Missing direct readback: ' + namespace)
        }
        console.log('Worker readback verified without native checksum echoes')
      }
    }
    assert.ok(requests.some(r => r.method === 'GET' && r.signed))
    assert.ok(requests.some(r => r.method === 'PUT' && r.signed))
    assert.ok(api.length > 0)
    for (const entry of api) {
      assert.ok(!entry.requestType || entry.requestType.startsWith('application/json'), `non-JSON control request: ${entry.requestType}`)
      assert.ok(!entry.responseType || entry.responseType.startsWith('application/json'), `non-JSON control response: ${entry.responseType}`)
      for (const body of [entry.request, entry.response]) {
        if (!body.length) continue
        assert.doesNotThrow(() => JSON.parse(body.toString('utf8')), 'control body must be JSON')
        for (const output of outputs) {
          assert.equal(body.includes(output), false, 'control body contains derived media')
          assert.equal(body.includes(output.subarray(0, 768).toString('base64')), false, 'control body contains base64 derivative')
        }
        for (const fixture of cases) {
          assert.equal(body.includes(fixture.body), false, 'control body contains original media')
          assert.equal(body.includes(fixture.body.subarray(0, 768).toString('base64')), false, 'control body contains base64 media')
        }
      }
    }
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
      try { await once(child, 'exit') } finally { clearTimeout(timer) }
    }))
    await ui?.close()
    if (proxy) { proxy.closeAllConnections(); await new Promise<void>(resolve => proxy?.close(() => resolve())) }
    if (http) { http.closeAllConnections(); await new Promise<void>(resolve => http?.close(() => resolve())) }
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server?.close(() => resolve())) }
    if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } })
    await rm(root, { recursive: true, force: true })
  }
}, 260_000)
