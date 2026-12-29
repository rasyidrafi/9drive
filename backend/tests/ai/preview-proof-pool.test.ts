import { mock, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { OwnedFile } from '../../src/modules/ai/people-thumbnail.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../../src/config/prisma.js')
const { encryptText } = require('../../src/utils/crypto.js')
const { captureProviderProof, captureProviderProofStatus } = require('../../src/modules/ai/preview-proof.js')

test('S3 proofs reuse leases but always fetch current config and object metadata', async () => {
  const encrypted = encryptText('preview-proof-pool-fixture')
  let bucket = 'first-bucket'
  const config = spyOn(prisma.s3StorageConfig, 'findFirstOrThrow').mockImplementation(async (query: unknown) => {
    assert.deepEqual(query, { where: { connectedAccountId: 'account', userId: 'owner', status: 'active', connectedAccount: { userId: 'owner', provider: 's3', status: 'connected' } } })
    return { region: 'test-region', endpoint: null, forcePathStyle: false,
      accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, bucket }
  })
  const clients: S3Client[] = []
  const requests: Array<{ key: string; bucket: string; signal: AbortSignal }> = []
  let mode: 'ok' | 'http-error' | 'transport-error' | 'pending' = 'ok'
  let version = 'v1'
  let etagOverride: string | undefined
  let started: (() => void) | undefined
  const destroyed: S3Client[] = []
  const destroy = spyOn(S3Client.prototype, 'destroy').mockImplementation(function (this: S3Client) {
    destroyed.push(this)
  })
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(function (this: S3Client, command: unknown, options: unknown) {
    assert.ok(command instanceof HeadObjectCommand)
    const signal = (options as { abortSignal: AbortSignal }).abortSignal
    clients.push(this)
    requests.push({ key: command.input.Key!, bucket: command.input.Bucket!, signal })
    if (mode === 'http-error') return Promise.reject({ $metadata: { httpStatusCode: 404 } })
    if (mode === 'transport-error') return Promise.reject(new Error('transport'))
    if (mode === 'pending') {
      started?.()
      return new Promise(() => {})
    }
    return Promise.resolve({ ETag: etagOverride ?? `"${version}"`, VersionId: version, ContentLength: 12, $metadata: { httpStatusCode: 200 } })
  } as typeof S3Client.prototype.send)
  const file = (key: string) => ({ provider: 's3', connectedAccountId: 'account', userId: 'owner', providerFileId: key, sizeBytes: 12n }) as OwnedFile
  try {
    assert.equal(await captureProviderProof(file('a')), JSON.stringify(['s3', '"v1"', 'v1', 12]))
    bucket = 'second-bucket'
    version = 'v2'
    assert.equal(await captureProviderProof(file('b')), JSON.stringify(['s3', '"v2"', 'v2', 12]))
    assert.equal(await captureProviderProof(file('a')), JSON.stringify(['s3', '"v2"', 'v2', 12]))
    assert.equal(clients[0], clients[1])
    assert.equal(clients[1], clients[2])
    assert.deepEqual(requests.map(({ key, bucket: value }) => [key, value]), [['a', 'first-bucket'], ['b', 'second-bucket'], ['a', 'second-bucket']])
    assert.equal(await clients[0]!.config.maxAttempts(), 1)
    mode = 'http-error'
    assert.equal(await captureProviderProof(file('missing')), null)
    mode = 'ok'
    await captureProviderProof(file('b'))
    assert.equal(clients[3], clients[4])
    mode = 'transport-error'
    assert.equal(await captureProviderProof(file('b')), null)
    assert.ok(destroyed.includes(clients[5]!))
    mode = 'ok'
    await captureProviderProof(file('b'))
    assert.notEqual(clients[5], clients[6])

    mode = 'pending'
    const controller = new AbortController()
    const requestStarted = new Promise<void>(resolve => { started = resolve })
    const pending = captureProviderProof(file('b'), controller.signal)
    await requestStarted
    controller.abort()
    await assert.rejects(pending)
    assert.equal(requests.at(-1)?.signal.aborted, true)
    assert.ok(destroyed.includes(clients[7]!))
    mode = 'ok'
    await captureProviderProof(file('b'))
    assert.notEqual(clients[7], clients[8])
    assert.equal(config.mock.calls.length, 9)
    etagOverride = '""'
    assert.equal(await captureProviderProof(file('a')), null, 'quoted-empty ETag is not a strong proof')
    etagOverride = undefined
    // Retire the last idle test client, including its eviction timer.
    mode = 'transport-error'
    await captureProviderProof(file('b'))
  } finally {
    send.mockRestore()
    destroy.mockRestore()
    config.mockRestore()
    mock.restore()
  }
})

test('classifies correct-length S3 HEAD validators and fails closed on missing metadata', async () => {
  const encrypted = encryptText('preview-proof-status-fixture')
  spyOn(prisma.s3StorageConfig, 'findFirstOrThrow').mockImplementation(async () => ({
    region: 'test-region', endpoint: null, forcePathStyle: false,
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, bucket: 'fixture',
  }))
  let etag: string | undefined
  let contentLength = 12
  let statusCode = 200
  let fail = false
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(function (_command: unknown) {
    if (fail) return Promise.reject(new Error('temporary'))
    return Promise.resolve({ ETag: etag, ContentLength: contentLength, $metadata: { httpStatusCode: statusCode } })
  } as typeof S3Client.prototype.send)
  const destroy = spyOn(S3Client.prototype, 'destroy').mockImplementation(() => {})
  const file = { provider: 's3', connectedAccountId: 'account', userId: 'owner', providerFileId: 'object', sizeBytes: 12n } as OwnedFile
  try {
    for (etag of [undefined, '', '   ', 'W/"weak"', ' W/"weak" ', '""', ' "" ']) {
      assert.deepEqual(await captureProviderProofStatus(file), { kind: 's3_unusable_validator' })
      assert.equal(await captureProviderProof(file), null)
    }
    etag = '"strong"'
    assert.deepEqual(await captureProviderProofStatus(file), {
      kind: 'validator', proof: JSON.stringify(['s3', '"strong"', null, 12]),
    })
    contentLength = 11
    assert.deepEqual(await captureProviderProofStatus(file), { kind: 'unavailable' })
    contentLength = 12
    statusCode = 403
    assert.deepEqual(await captureProviderProofStatus(file), { kind: 'unavailable' })
    statusCode = 200
    fail = true
    assert.deepEqual(await captureProviderProofStatus(file), { kind: 'unavailable' })
  } finally {
    send.mockRestore()
    destroy.mockRestore()
    mock.restore()
  }
})
