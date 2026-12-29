import { validFixturePresign } from './fixture-presign.js'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:https'

export const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex')
type ObjectData = { body: Buffer; mime: string }
type Operation = { key: string; method: string; range?: string }

// Bind a single synthetic account to loopback. Document the signed header
// contract at the data boundary without ever persisting a URL or credential.
export async function directArtifactFixture() {
  const cert = process.env.DIRECT_COMPRESSION_E2E_CERT
  const key = process.env.DIRECT_COMPRESSION_E2E_KEY
  assert.ok(cert && key, 'Run with the isolated HTTPS fixture harness')
  const objects = new Map<string, ObjectData>()
  const operations: Operation[] = []
  const errors: string[] = []
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'https://127.0.0.1')
      const method = req.method ?? ''
      assert.match(url.pathname, /^\/fixture\//)
      const key = decodeURIComponent(url.pathname.slice('/fixture/'.length))
      const range = req.headers.range
      operations.push({ method, key, range })
      if (method === 'PUT' || method === 'GET') {
        assert.ok(await validFixturePresign(req, url), 'S3 signature must match the actual request')
        assert.ok(!req.headers.authorization && !req.headers.cookie && !req.headers['x-worker-lease'])
        assert.ok(/^[0-9a-f]{64}$/.test(url.searchParams.get('X-Amz-Signature') ?? ''))
        assert.equal(url.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256')
        const expires = Number(url.searchParams.get('X-Amz-Expires'))
        assert.ok(expires > 0 && expires <= 300)
        const signed = url.searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []
        assert.ok(signed.includes('host') && signed.every(h => req.headers[h] !== undefined))
        if (range) assert.ok(signed.includes('range'))
        if (method === 'GET' && !key.startsWith('.9drive-private/')) assert.ok(signed.includes('if-match'))
        if (method === 'PUT') {
          for (const h of ['content-type', 'content-length', 'if-none-match', 'x-amz-checksum-sha256']) assert.ok(signed.includes(h))
          assert.ok(key.startsWith('.9drive-private/'))
          assert.equal(req.headers['if-none-match'], '*')
          if (objects.has(key)) return res.writeHead(412).end()
          const chunks: Buffer[] = []
          for await (const chunk of req) chunks.push(Buffer.from(chunk))
          const body = Buffer.concat(chunks)
          const checksum = Buffer.from(sha(body), 'hex').toString('base64')
          assert.equal(body.length, Number(req.headers['content-length']))
          assert.equal(req.headers['x-amz-checksum-sha256'], checksum)
          objects.set(key, { body, mime: req.headers['content-type']! })
          return res.writeHead(200, { etag: '"' + sha(body) + '"', 'x-amz-checksum-sha256': checksum }).end()
        }
      } else {
        assert.ok(req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 '))
        if (method === 'DELETE') { objects.delete(key); return res.writeHead(204).end() }
        assert.equal(method, 'HEAD')
      }
      const data = objects.get(key)
      if (!data) return res.writeHead(404).end()
      const { body, mime } = data
      const etag = '"' + sha(body) + '"'
      if (req.headers['if-match'] && req.headers['if-match'] !== etag) return res.writeHead(412).end()
      const bounds = /^bytes=(\d+)-(\d+)$/.exec(range ?? '')
      if (range && !bounds) return res.writeHead(416).end()
      const start = bounds ? Number(bounds[1]) : 0
      const end = bounds ? Number(bounds[2]) : body.length - 1
      if (end >= body.length || start > end) return res.writeHead(416).end()
      res.writeHead(bounds ? 206 : 200, {
        etag, 'content-type': mime, 'content-length': end - start + 1,
        'last-modified': 'Thu, 01 Jan 2026 00:00:00 GMT',
        'x-amz-checksum-sha256': Buffer.from(sha(body), 'hex').toString('base64'),
        ...(bounds && { 'content-range': 'bytes ' + start + '-' + end + '/' + body.length }),
      })
      return res.end(method === 'HEAD' ? undefined : body.subarray(start, end + 1))
    } catch (error) {
      errors.push(error instanceof Error ? error.name : 'unexpected')
      return res.writeHead(400).end()
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const endpoint = 'https://127.0.0.1:' + address.port
  return {
    endpoint, objects, operations,
    async seed(userId: string) {
      const { prisma } = await import('../src/config/prisma.js')
      const { encryptText } = await import('../src/utils/crypto.js')
      const account = await prisma.connectedAccount.create({ data: { userId, provider: 's3', providerAccountId: randomUUID(),
        email: 'fixture@example.invalid', scopes: [], status: 'connected' } })
      await prisma.storageAccount.create({ data: { connectedAccountId: account.id } })
      await prisma.s3StorageConfig.create({ data: { userId, connectedAccountId: account.id, name: 'fixture', bucket: 'fixture',
        region: 'us-east-1', endpoint, accessKeyIdEncrypted: encryptText('fixture'), secretAccessKeyEncrypted: encryptText('fixture') } })
      return async (name: string, body: Buffer, mimeType: string) => {
        const providerFileId = randomUUID()
        objects.set(providerFileId, { body, mime: mimeType })
        return await prisma.file.create({ data: { userId, connectedAccountId: account.id, provider: 's3', providerFileId,
          name, mimeType, sizeBytes: body.length, uploadedAt: new Date('2024-01-02T00:00:00Z'), status: 'active' },
          include: { connectedAccount: true } })
      }
    },
    async close() {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      assert.deepEqual(errors, [], 'the storage endpoint received an invalid request')
    },
  }
}

export async function readDirectArtifact(url: string, proof?: { bytes: number; digest: string }) {
  const parsed = new URL(url)
  assert.equal(parsed.hostname, '127.0.0.1')
  assert.equal(parsed.protocol, 'https:')
  assert.ok(parsed.pathname.startsWith('/fixture/.9drive-private/'))
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) })
  assert.equal(response.status, 200)
  const data = Buffer.from(await response.arrayBuffer())
  if (proof) {
    assert.equal(data.length, proof.bytes)
    assert.equal(sha(data), proof.digest)
  }
  return data
}
