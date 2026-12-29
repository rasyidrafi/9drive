import { validFixturePresign } from './fixture-presign.js'
import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer as createHttpsServer } from 'node:https'
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

const database = process.env.RECOVERY_TEST_DATABASE_URL
if (database) {
  const url = new URL(database)
  assert.equal(url.protocol, 'mysql:')
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/recovery_job_test\w*$/)
  assert.equal(url.search, '')
}
Object.assign(process.env, { DATABASE_URL: database ?? 'mysql://unused:unused@127.0.0.1:1/recovery_job_test', FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4), AI_ENABLED: 'false' })
const { prisma } = await import('../src/config/prisma.js')
afterAll(async () => { await prisma.$disconnect() })
const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex')
const checksum = (body: Buffer) => createHash('sha256').update(body).digest('base64')
const etag = (body: Buffer) => `"${createHash('md5').update(body).digest('hex')}"`

test.skipIf(!database)('direct multipart resumes after lost acknowledgement, expiry and offline worker', async () => {
  const { encryptText } = await import('../src/utils/crypto.js')
  const { signAccessToken } = await import('../src/utils/jwt.js')
  const objects = new Map<string, Buffer>()
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>()
  const providerRequests: Array<{ method: string; part: string | null; secure: boolean; authorized: boolean }> = []
  const control: Array<{ path: string; request: Buffer; response: Buffer; reqType: string; resType: string }> = []
  const forbiddenSignatures = new Set<string>()
  let deniedExpired = 0, droppedAck = 0, listParts = 0
  let dropNextAck = false
  let ono: ChildProcess | undefined
  let https: ReturnType<typeof createHttpsServer> | undefined
  let insecure: ReturnType<typeof createHttpServer> | undefined
  let proxy: ReturnType<typeof createHttpServer> | undefined
  let ownerId: string | undefined
  const source = randomBytes(16 * 1024 * 1024 + 4097)
  const sentinels = [0, 96, 8_388_609, 16_777_218].map(offset => source.subarray(offset, offset + 63))
  const originalDigest = sha(source)
  try {
    assert.equal(await prisma.user.count(), 0, 'requires an empty disposable database')
    const provider = async (req: IncomingMessage, res: ServerResponse, secure: boolean) => {
      try {
        const url = new URL(req.url ?? '/', 'https://127.0.0.1')
        const key = decodeURIComponent(url.pathname.replace(/^\/fixture\//, ''))
        const id = url.searchParams.get('uploadId'), part = url.searchParams.get('partNumber')
        const signature = url.searchParams.get('X-Amz-Signature')
        const authorization = Boolean(req.headers.authorization)
        providerRequests.push({ method: req.method ?? '', part, secure, authorized: authorization })
        if (!authorization && !signature) return res.writeHead(403).end()
        if (req.method === 'PUT' && (!signature || authorization)) return res.writeHead(403).end()
        if (req.method === 'PUT' && signature && forbiddenSignatures.has(signature)) { deniedExpired++; return res.writeHead(403).end() }
        if (url.searchParams.has('X-Amz-Signature') && !await validFixturePresign(req, url)) return res.writeHead(403).end()
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const body = Buffer.concat(chunks)
        const xml = (value: string) => res.writeHead(200, { 'content-type': 'application/xml' }).end(value)
        if (req.method === 'POST' && url.searchParams.has('uploads')) {
          const uploadId = randomUUID(); uploads.set(uploadId, { key, parts: new Map() })
          return xml(`<InitiateMultipartUploadResult><Bucket>fixture</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`)
        }
        if (id && req.method === 'PUT' && part) {
          const upload = uploads.get(id)
          if (!upload || upload.key !== key || req.headers['x-amz-checksum-sha256'] !== checksum(body)) return res.writeHead(400).end()
          upload.parts.set(Number(part), body)
          return res.writeHead(200, { etag: etag(body), 'x-amz-checksum-sha256': checksum(body) }).end()
        }
        if (id && req.method === 'GET') {
          listParts++
          const upload = uploads.get(id)
          if (!upload || upload.key !== key) return res.writeHead(404).end()
          // Reproduce both forms of nonstandard pagination. Part 2 returns the whole list,
          // while part 3 ignores the marker but still limits the first page to one entry.
          const marker = 0
          const max = upload.parts.size === 2 ? 1000 : Number(url.searchParams.get('max-parts') ?? 1000)
          const parts = [...upload.parts].sort(([a], [b]) => a - b).filter(([number]) => number > marker).slice(0, max)
            .map(([number, bytes]) => `<Part><PartNumber>${number}</PartNumber><ETag>${etag(bytes)}</ETag><Size>${bytes.length}</Size><ChecksumSHA256>${checksum(bytes)}</ChecksumSHA256></Part>`).join('')
          return xml(`<ListPartsResult><Bucket>fixture</Bucket><Key>${key}</Key><UploadId>${id}</UploadId><IsTruncated>false</IsTruncated>${parts}</ListPartsResult>`)
        }
        if (id && req.method === 'POST') {
          const upload = uploads.get(id)
          if (!upload || upload.key !== key) return res.writeHead(404).end()
          const result = Buffer.concat([...upload.parts].sort(([a], [b]) => a - b).map(([, bytes]) => bytes))
          objects.set(key, result); uploads.delete(id)
          return xml(`<CompleteMultipartUploadResult><Bucket>fixture</Bucket><Key>${key}</Key><ETag>${etag(result)}</ETag></CompleteMultipartUploadResult>`)
        }
        if (id && req.method === 'DELETE') { uploads.delete(id); return res.writeHead(204).end() }
        const bytes = objects.get(key)
        if (!bytes) return res.writeHead(404).end()
        res.writeHead(200, { etag: etag(bytes), 'content-length': bytes.length })
        return res.end(req.method === 'HEAD' ? undefined : bytes)
      } catch { return res.writeHead(500).end() }
    }
    https = createHttpsServer({ key: await readFile(process.env.DIRECT_COMPRESSION_E2E_KEY!), cert: await readFile(process.env.DIRECT_COMPRESSION_E2E_CERT!) }, (req, res) => { void provider(req, res, true) }).listen(0, '127.0.0.1')
    insecure = createHttpServer((req, res) => { void provider(req, res, false) }).listen(0, '127.0.0.1')
    await Promise.all([once(https, 'listening'), once(insecure, 'listening')])
    const httpsAddress = https.address(), insecureAddress = insecure.address()
    assert.ok(httpsAddress && typeof httpsAddress !== 'string' && insecureAddress && typeof insecureAddress !== 'string')
    const probe = createNetServer().listen(0, '127.0.0.1'); await once(probe, 'listening')
    const address = probe.address(); assert.ok(address && typeof address !== 'string')
    const port = address.port
    await new Promise<void>(resolve => probe.close(() => resolve()))
    ono = spawn(process.execPath, ['src/server.ts'], { env: { ...process.env, APP_HOST: '127.0.0.1', APP_PORT: String(port), TRUSTED_COMPRESSION_WORKER_ID: randomUUID() }, stdio: ['ignore', 'ignore', 'pipe'] })
    let ready = false
    for (let i = 0; i < 100 && !ready; i++) {
      assert.equal(ono.exitCode, null, 'Ono exited')
      try { const res = await fetch(`http://127.0.0.1:${port}/health`); await res.body?.cancel(); ready = res.ok } catch { await delay(100) }
    }
    assert.ok(ready, 'Ono did not start')
    proxy = createHttpServer((req, res) => {
      const inbound: Buffer[] = [], outbound: Buffer[] = []
      const entry = { path: req.url ?? '', request: Buffer.alloc(0), response: Buffer.alloc(0), reqType: String(req.headers['content-type'] ?? ''), resType: '' }
      control.push(entry)
      req.on('data', chunk => inbound.push(Buffer.from(chunk)))
      const upstream = httpRequest({ hostname: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers }, response => {
        entry.resType = String(response.headers['content-type'] ?? '')
        response.on('data', chunk => outbound.push(Buffer.from(chunk)))
        response.on('end', () => { entry.request = Buffer.concat(inbound); entry.response = Buffer.concat(outbound) })
        if (dropNextAck && req.url?.startsWith('/uploads/resumable/ack/') && response.statusCode === 200) {
          dropNextAck = false; droppedAck++; response.resume(); res.destroy(); return
        }
        res.writeHead(response.statusCode ?? 502, response.headers); response.pipe(res)
      })
      upstream.on('error', () => { if (!res.destroyed) res.writeHead(502).end() })
      req.pipe(upstream)
    }).listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    const proxyAddress = proxy.address(); assert.ok(proxyAddress && typeof proxyAddress !== 'string')
    const base = `http://127.0.0.1:${proxyAddress.port}`
    const user = await prisma.user.create({ data: { name: 'fixture', email: `${randomUUID()}@example.test`, passwordHash: 'unused' } }); ownerId = user.id
    const session = await prisma.userSession.create({ data: { userId: user.id, refreshTokenHash: 'unused', expiresAt: new Date(Date.now() + 600_000) } })
    const auth = signAccessToken({ sub: user.id, sid: session.id })
    const accountFor = async (endpoint: string) => {
      const account = await prisma.connectedAccount.create({ data: { userId: user.id, provider: 's3', providerAccountId: randomUUID(), email: user.email, scopes: [] } })
      await prisma.storageAccount.create({ data: { connectedAccountId: account.id } })
      await prisma.s3StorageConfig.create({ data: { userId: user.id, connectedAccountId: account.id, name: 'fixture', bucket: 'fixture', region: 'us-east-1', endpoint, accessKeyIdEncrypted: encryptText('fixture'), secretAccessKeyEncrypted: encryptText('fixture') } })
      return account.id
    }
    const secureId = await accountFor(`https://127.0.0.1:${httpsAddress.port}`)
    const insecureId = await accountFor(`http://127.0.0.1:${insecureAddress.port}`)
    const call = async (path: string, body?: unknown, method = 'POST') => {
      const response = await fetch(base + path, { method, headers: { authorization: `Bearer ${auth}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) : null }
    }
    const okay = async (path: string, body?: unknown, method = 'POST') => {
      const result = await call(path, body, method)
      assert.ok(result.status >= 200 && result.status < 300, `${path}: HTTP ${result.status} ${JSON.stringify(result.body)}`)
      return result.body
    }
    const start = { fileName: 'large.png', mimeType: 'image/png', sizeBytes: String(source.length), sha256: originalDigest, allowDuplicate: true, targetAccountId: secureId }
    const init = await okay('/uploads/resumable/init', start)
    const partSize = Number(init.partSize)
    assert.equal(partSize, 8 * 1024 * 1024)
    const parts = [source.subarray(0, partSize), source.subarray(partSize, partSize * 2), source.subarray(partSize * 2)]
    assert.ok(parts.every(part => part.length > 0))
    const descriptor = (index: number) => ({ offset: index * partSize, bytes: parts[index]!.length, sha256: sha(parts[index]!) })
    const ticketFor = (index: number) => okay(`/uploads/resumable/part/${init.sessionId}`, descriptor(index))
    const ack = (index: number) => okay(`/uploads/resumable/ack/${init.sessionId}`, descriptor(index))
    const put = async (ticket: { url: string; headers: Record<string, string> }, index: number) => await fetch(ticket.url, { method: 'PUT', headers: ticket.headers, body: new Uint8Array(parts[index]!) })
    const first = await ticketFor(0)
    assert.equal(new URL(first.url).protocol, 'https:')
    assert.equal((await put(first, 0)).status, 200)
    // Lose the response after Ono verifies provider state and commits the first acknowledgement.
    dropNextAck = true
    await assert.rejects(call(`/uploads/resumable/ack/${init.sessionId}`, descriptor(0)))
    assert.equal(droppedAck, 1)
    const status = await okay(`/uploads/resumable/status/${init.sessionId}`, undefined, 'GET')
    assert.equal(status.offset, String(partSize))
    assert.equal((await ack(0)).offset, String(partSize), 'ack retry must be idempotent')
    const oldTicket = await ticketFor(1)
    const oldSignature = new URL(oldTicket.url).searchParams.get('X-Amz-Signature'); assert.ok(oldSignature)
    forbiddenSignatures.add(oldSignature)
    assert.equal((await put(oldTicket, 1)).status, 403, 'provider simulates an expired signed URL')
    await delay(1100) // SigV4 timestamps have one-second granularity.
    const fresh = await ticketFor(1)
    assert.notEqual(new URL(fresh.url).searchParams.get('X-Amz-Signature'), oldSignature)
    assert.equal((await put(fresh, 1)).status, 200)
    assert.ok([...uploads.values()].some(upload => upload.parts.has(2)), 'provider retained second part')
    // An uploaded part whose acknowledgement never reached Ono is recovered from S3 ListParts.
    assert.equal((await okay(`/uploads/resumable/status/${init.sessionId}`, undefined, 'GET')).offset, String(partSize))
    const listBeforeResume = listParts
    assert.equal((await ack(1)).offset, String(partSize * 2))
    assert.equal(listParts, listBeforeResume + 1, 'resume must reconcile the provider part')
    const third = await ticketFor(2)
    assert.equal((await put(third, 2)).status, 200)
    const beforeLast = listParts
    assert.equal((await ack(2)).status, 'completed')
    assert.equal(listParts, beforeLast + 2, 'an ignored marker must be reconciled against exactly one additional page')
    assert.equal(deniedExpired, 1)
    assert.ok(listParts >= 3, 'every part must be verified against S3')
    const file = await prisma.file.findUniqueOrThrow({ where: { id: init.sessionId } })
    assert.deepEqual(objects.get(file.providerFileId), source)
    assert.equal(sha(objects.get(file.providerFileId)!), originalDigest)
    assert.equal(file.pendingSha256, originalDigest)
    assert.equal(file.contentSha256, null)
    assert.equal(await prisma.registeredWorker.count(), 0, 'fixture has no online workers')
    const queued = await okay('/compression/jobs', { fileIds: [file.id], folderIds: [], expectedMode: 'review' })
    assert.equal(queued.queued, 1)
    await delay(250)
    const job = await prisma.compressionJob.findFirstOrThrow({ where: { fileId: file.id } })
    assert.equal(job.status, 'queued', 'offline worker must leave compression queued')
    assert.equal(job.attempt, 0)
    assert.equal(job.objectId, null)
    assert.equal((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).providerFileId, file.providerFileId)
    assert.deepEqual(objects.get(file.providerFileId), source)
    const bad = await call('/uploads/resumable/init', { ...start, targetAccountId: insecureId, fileName: 'insecure.png' })
    assert.equal(bad.status, 201)
    const unsigned = await call(`/uploads/resumable/part/${bad.body.sessionId}`, descriptor(0))
    assert.equal(unsigned.status, 502)
    assert.equal(unsigned.body.code, 'DIRECT_UPLOAD_UNSUPPORTED')
    assert.equal(providerRequests.filter(req => !req.secure && req.method === 'PUT').length, 0, 'no insecure data PUT')
    assert.equal(providerRequests.filter(req => req.method === 'PUT' && req.authorized).length, 0, 'application credential must never reach S3')
    assert.ok(control.some(entry => entry.path.startsWith('/uploads/resumable/part/') && entry.request.length > 0 && entry.response.length > 0))
    assert.ok(control.some(entry => entry.path.startsWith('/uploads/resumable/ack/') && entry.request.length > 0 && entry.response.length > 0))
    for (const entry of control) {
      assert.ok(!entry.reqType || entry.reqType.startsWith('application/json'))
      assert.ok(!entry.resType || entry.resType.startsWith('application/json'))
      for (const body of [entry.request, entry.response]) {
        assert.ok(body.length < 64 * 1024, 'control body must remain bounded metadata')
        if (!body.length) continue
        assert.doesNotThrow(() => JSON.parse(body.toString('utf8')))
        for (const sentinel of sentinels) {
          assert.equal(body.includes(sentinel), false, 'raw source content crossed Ono')
          assert.equal(body.includes(sentinel.toString('base64')), false, 'base64 source content crossed Ono')
        }
      }
    }
  } finally {
    if (ono && ono.exitCode === null && ono.signalCode === null) {
      ono.kill('SIGTERM')
      const timer = setTimeout(() => ono?.kill('SIGKILL'), 3000)
      try { await once(ono, 'exit') } finally { clearTimeout(timer) }
    }
    if (proxy) { proxy.closeAllConnections(); await new Promise<void>(resolve => proxy?.close(() => resolve())) }
    if (https) { https.closeAllConnections(); await new Promise<void>(resolve => https?.close(() => resolve())) }
    if (insecure) { insecure.closeAllConnections(); await new Promise<void>(resolve => insecure?.close(() => resolve())) }
    if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } })
  }
}, 260_000)
