import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { onTestFinished, spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { processingObjectKey } from '../src/modules/workers/processing-object.js'

export const receipt = (jobId: string, name: string, mime = 'image/webp') => {
  const digest = randomUUID().replaceAll('-', '').repeat(2)
  return { key: processingObjectKey({ jobId, name, digest }), bytes: 256, digest, mime }
}

export async function verifiedHeads(describe: (key: string) => { bytes: number; mime: string; etag?: string }) {
  const { prisma } = await import('../src/config/prisma.js')
  const old = prisma.privateArtifact.findFirst
  Reflect.set(prisma.privateArtifact, 'findFirst', async ({ where }: any) => ({
    objectKey: where.objectKey, verifiedEtag: '"verified"', verifiedVersion: null,
  }))
  const send = spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown) => {
    assert.ok(command instanceof HeadObjectCommand)
    const info = describe(command.input.Key!)
    return { ETag: info.etag ?? '"verified"', ContentLength: info.bytes, ContentType: info.mime }
  }) as typeof S3Client.prototype.send)
  onTestFinished(() => {
    Reflect.set(prisma.privateArtifact, 'findFirst', old)
    send.mockRestore()
  })
}

export async function signingFixture() {
  const { encryptText } = await import('../src/utils/crypto.js')
  const encrypted = encryptText('fixture')
  return async ({ where }: any) => {
    assert.equal(where.userId, 'owner')
    assert.equal(where.connectedAccountId, 'account')
    assert.equal(where.connectedAccount.status, 'connected')
    return { bucket: 'fixture', endpoint: 'https://s3.example.test', forcePathStyle: true, region: 'us-east-1',
      accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted }
  }
}

export async function assertStorageRedirect(response: Response, key: string) {
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(response.headers.get('etag'), null)
  assert.equal(response.headers.get('content-range'), null)
  assert.equal(await response.text(), '')
  const url = new URL(response.headers.get('location')!)
  assert.equal(url.origin, 'https://s3.example.test')
  assert.equal(url.pathname, `/fixture/${key}`)
  assert.ok(url.searchParams.has('X-Amz-Signature'))
}
