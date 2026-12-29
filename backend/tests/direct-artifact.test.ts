import { mock, test } from 'bun:test'
import assert from 'node:assert/strict'
import { S3Client } from '@aws-sdk/client-s3'

const client = new S3Client({ region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true,
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' } })
let result: Record<string, unknown> = {}
let input: Record<string, unknown> = {}
let releases = 0
client.send = (async (command: { input: Record<string, unknown> }) => { input = command.input; return result }) as typeof client.send
mock.module('../src/modules/s3/s3.service.js', () => ({
  getS3ConfigForAccount: async (account: string, owner: string) => {
    assert.equal(account, 'account'); assert.equal(owner, 'owner'); return { bucket: 'bucket' }
  },
  acquireS3Client: () => ({ client, release: () => { releases++ } }),
}))

let generation: { etag: string; version: string | null } | undefined
const writes: string[] = []
mock.module('../src/modules/s3/private-artifacts.js', () => ({
  confirmArtifactGeneration: async (_file: unknown, proof: { etag: string; version: string | null }) => {
    generation = { etag: proof.etag, version: proof.version }
  },
  requireArtifactGeneration: async (_file: unknown, proof: { etag: string; version: string | null }) => {
    if (!generation || proof.version !== generation.version || proof.etag !== generation.etag) throw new Error('Changed generation')
  },
  registerArtifact: async (file: { id: string }, input: { key: string }) => {
    assert.equal(file.id, 'file')
    writes.push(input.key)
  },
}))

test('artifact signatures bind write constraints and HEAD verifies provider checksum', async () => {
  const { signArtifactPut, signArtifactGet, verifyArtifactHead, confirmArtifact } = await import('../src/modules/s3/direct-artifact.js')
  const file = { id: 'file', userId: 'owner', connectedAccountId: 'account', provider: 's3', providerFileId: 'original' }
  const options = { expiresAt: new Date(Date.now() + 90_000), key: '.9drive-private/random', bytes: 42, digest: 'ab'.repeat(32), mime: 'video/mp4' }
  const put = await signArtifactPut(file, options)
  const url = new URL(put.url)
  assert.equal(url.searchParams.get('X-Amz-Expires'), '45')
  for (const name of Object.keys(put.headers)) assert.ok(url.searchParams.get('X-Amz-SignedHeaders')?.split(';').includes(name))
  assert.equal(put.headers['if-none-match'], '*')
  assert.equal(put.headers['x-amz-checksum-sha256'], Buffer.from(options.digest, 'hex').toString('base64'))
  result = { ETag: '"first"', VersionId: 'version1', ContentLength: 42, ContentType: options.mime, ChecksumSHA256: put.headers['x-amz-checksum-sha256'] }
  await confirmArtifact(file, options)
  assert.deepEqual(generation, { etag: '"first"', version: 'version1' })
  await verifyArtifactHead(file, options)
  assert.equal(input.ChecksumMode, 'ENABLED')
  result = { ...result, ChecksumSHA256: 'wrong' }
  await assert.rejects(verifyArtifactHead(file, options), /metadata mismatch/)
  await assert.rejects(signArtifactGet(file, options), /metadata mismatch/)
  result = { ...result, ChecksumSHA256: undefined, ETag: '"changed"' }
  await assert.rejects(signArtifactGet(file, options), /Changed generation/)
  result = { ...result, ETag: '"first"', VersionId: 'version2' }
  await assert.rejects(signArtifactGet(file, options), /Changed generation/)
  result = { ...result, VersionId: 'version1' }
  const get = new URL(await signArtifactGet(file, options))
  assert.equal(get.searchParams.get('X-Amz-Expires'), '45')
  assert.equal(get.searchParams.get('versionId'), 'version1')
  await assert.rejects(signArtifactPut(file, { ...options, key: 'original' }), /Invalid artifact/)
  await assert.rejects(signArtifactPut(file, { ...options, key: '.9drive-private/../original' }), /Invalid artifact/)
  await assert.rejects(signArtifactPut(file, { ...options, digest: 'AB'.repeat(32) }), /Invalid artifact/)
  const expiresAt = new Date(Date.now() + 10_000)
  for (const ticket of [(await signArtifactPut(file, { ...options, expiresAt })).url, await signArtifactGet(file, { ...options, expiresAt })]) {
    const ttl = Number(new URL(ticket).searchParams.get('X-Amz-Expires'))
    assert.ok(ttl > 0 && ttl <= 10)
  }
  for (const end of [null, new Date(0), new Date(Date.now() + 700)]) {
    await assert.rejects(signArtifactPut(file, { ...options, expiresAt: end }), /Expired artifact lease/)
    await assert.rejects(signArtifactGet(file, { ...options, expiresAt: end }), /Expired artifact lease/)
  }
  assert.deepEqual(writes, [options.key, options.key])
  assert.equal(releases, 16)
  client.destroy()
})
