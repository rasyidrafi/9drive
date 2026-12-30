import { onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { DeleteObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'

// The AWS operations below are mocked; no services are used.
Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

async function loadServices() {
  const { encryptText } = await import('../src/utils/crypto.js')
  const s3 = await import('../src/modules/s3/s3.service.js')
  return { ...s3, encryptText }
}

async function probeConfig(encryptText: (value: string) => string) {
  return {
    region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true, bucket: 'fixture-bucket',
    accessKeyIdEncrypted: encryptText('fixture-access'), secretAccessKeyEncrypted: encryptText('fixture-secret'),
  }
}

test('etag modes classify strong, blank, absent and weak ETags', async () => {
  const { classifyEtagMode } = await loadServices()
  assert.equal(classifyEtagMode('"known"'), 'strong')
  assert.equal(classifyEtagMode('""'), 'dated')
  assert.equal(classifyEtagMode(''), 'dated')
  assert.equal(classifyEtagMode(undefined), 'dated')
  assert.equal(classifyEtagMode('W/"known"'), 'dated')
})

test('the probe classifies by HEAD and always deletes its probe object', async () => {
  const { probeS3Etag, encryptText } = await loadServices()
  const config = await probeConfig(encryptText)
  const operations: string[] = []
  let headEtag: string | undefined = '"known"'
  let headFails = false
  const spy = spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown) => {
    if (command instanceof PutObjectCommand) operations.push(`put:${command.input.Key}`)
    if (command instanceof HeadObjectCommand) {
      operations.push(`head:${command.input.Key}`)
      if (headFails) throw new Error('fixture head failure')
      return { ETag: headEtag }
    }
    if (command instanceof DeleteObjectCommand) operations.push(`delete:${command.input.Key}`)
    return {}
  }) as typeof S3Client.prototype.send)
  onTestFinished(() => spy.mockRestore())

  const strong = await probeS3Etag(config)
  assert.equal(strong.etagMode, 'strong')
  assert.ok(strong.etagProbeAt instanceof Date)
  headEtag = '""'
  assert.equal((await probeS3Etag(config)).etagMode, 'dated')
  headEtag = undefined
  assert.equal((await probeS3Etag(config)).etagMode, 'dated')
  headFails = true
  await assert.rejects(probeS3Etag(config))
  const puts = operations.filter((entry) => entry.startsWith('put:'))
  const deletes = operations.filter((entry) => entry.startsWith('delete:'))
  assert.equal(puts.length, 4)
  assert.equal(deletes.length, 4)
  assert.ok(puts.every((entry) => entry.startsWith('put:.9drive-probe/')))
})
