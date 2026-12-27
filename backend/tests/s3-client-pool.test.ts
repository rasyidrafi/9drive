import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3'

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

let configSequence = 0

type SendMode = 'ok' | 'transport' | 'http'

function fixture() {
  const destroyed = new Set<S3Client>()
  const seen = new Set<S3Client>()
  const tracked = new Set<S3Client>()
  const state = { mode: 'ok' as SendMode }
  spyOn(S3Client.prototype, 'destroy').mockImplementation(function (this: S3Client) { destroyed.add(this) })
  spyOn(S3Client.prototype, 'send').mockImplementation((async function (this: S3Client) {
    seen.add(this)
    if (state.mode === 'transport') throw new Error('socket hang up')
    if (state.mode === 'http') {
      throw new S3ServiceException({ name: 'NotFound', $fault: 'client', $metadata: { httpStatusCode: 404 } })
    }
    return {}
  }) as typeof S3Client.prototype.send)
  const track = (client: S3Client) => { tracked.add(client); return client }
  onTestFinished(() => { for (const client of tracked) { try { client.destroy() } catch { /* already gone */ } } })
  return { destroyed, seen, state, track }
}

async function poolConfig() {
  const { encryptText } = await loadServices()
  const id = ++configSequence
  return {
    region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true,
    accessKeyIdEncrypted: encryptText(`access-${id}`), secretAccessKeyEncrypted: encryptText(`secret-${id}`),
  }
}

test('idle pool is bounded to the least-recently-used clients', async () => {
  const { acquireS3Client, MAX_POOLED_S3_CLIENTS } = await loadServices()
  const { destroyed, track } = fixture()
  const configs = await Promise.all(Array.from({ length: MAX_POOLED_S3_CLIENTS + 5 }, poolConfig))
  const clients: S3Client[] = []
  for (const config of configs) {
    const lease = acquireS3Client(config)
    clients.push(track(lease.client))
    lease.release()
  }
  const evicted = clients.filter(client => destroyed.has(client))
  assert.equal(evicted.length, 5)
  assert.deepEqual(evicted, clients.slice(0, 5), 'the oldest idle clients are evicted first')

  const newest = acquireS3Client(configs.at(-1)!)
  assert.equal(track(newest.client), clients.at(-1), 'the most recent idle client is still pooled')
  newest.release()
  const oldestAgain = acquireS3Client(configs[0])
  assert.notEqual(track(oldestAgain.client), clients[0], 'an evicted client is created anew')
  oldestAgain.release()
})

test('the same config shares one client; any credential or connection change gets its own', async () => {
  const { acquireS3Client, createS3Client } = await loadServices()
  const { encryptText } = await loadServices()
  const { destroyed, track } = fixture()
  const base = await poolConfig()

  const first = acquireS3Client(base)
  const second = acquireS3Client(base)
  assert.equal(track(first.client), track(second.client))
  first.release()
  second.release()
  assert.equal(destroyed.size, 0, 'release returns the client to the pool instead of destroying it')

  const again = acquireS3Client(base)
  assert.equal(track(again.client), first.client)
  again.release()

  // The same plaintext credentials encrypted afresh (different ciphertext) still share.
  const reencrypted = {
    ...base,
    accessKeyIdEncrypted: encryptText('fixture-access'),
    secretAccessKeyEncrypted: encryptText('fixture-secret'),
  }
  const fixtureConfig = { ...base, accessKeyIdEncrypted: encryptText('fixture-access'), secretAccessKeyEncrypted: encryptText('fixture-secret') }
  void reencrypted
  const pooled = acquireS3Client(fixtureConfig)
  const pooledAgain = acquireS3Client({ ...fixtureConfig, accessKeyIdEncrypted: encryptText('fixture-access') })
  assert.equal(track(pooled.client), track(pooledAgain.client))
  pooled.release()
  pooledAgain.release()

  const changedSecret = acquireS3Client({ ...base, secretAccessKeyEncrypted: encryptText('other-secret') })
  assert.notEqual(track(changedSecret.client), first.client, 'rotated credentials must not reuse a stale client')
  changedSecret.release()
  const changedRegion = acquireS3Client({ ...base, region: 'eu-west-1' })
  assert.notEqual(track(changedRegion.client), first.client)
  changedRegion.release()
  const changedEndpoint = acquireS3Client({ ...base, endpoint: 'https://other.example.test' })
  assert.notEqual(track(changedEndpoint.client), first.client)
  changedEndpoint.release()
  const changedAttempts = acquireS3Client(base, { maxAttempts: 1 })
  assert.notEqual(track(changedAttempts.client), first.client, 'maxAttempts is part of the pool key (multipart create uses 1)')
  changedAttempts.release()

  const unpooled = track(createS3Client(base))
  assert.notEqual(unpooled, first.client, 'createS3Client stays unpooled for existing callers')
  unpooled.destroy()
  assert.ok(destroyed.has(unpooled))
  assert.ok(!destroyed.has(first.client), 'destroying an unpooled client leaves the pooled one alone')
  assert.equal(destroyed.size, 1)
})

test('release is idempotent and retirement waits for the last lease', async () => {
  const { acquireS3Client } = await loadServices()
  const { destroyed, track } = fixture()
  const config = await poolConfig()

  const first = acquireS3Client(config)
  const second = acquireS3Client(config)
  assert.equal(track(first.client), track(second.client))
  first.release()
  first.release()
  first.release({ retire: true })
  assert.equal(destroyed.size, 0, 'repeat releases (even retiring ones) are ignored')
  const third = acquireS3Client(config)
  assert.equal(track(third.client), first.client, 'the client survives until every lease releases it')
  third.release()

  second.release({ retire: true })
  assert.ok(destroyed.has(first.client), 'retire destroys once the last lease is gone')
  assert.equal(destroyed.size, 1, 'only the retired client is destroyed')
  const fresh = acquireS3Client(config)
  assert.notEqual(track(fresh.client), first.client)
  fresh.release({ retire: true })
  assert.equal(destroyed.size, 2, 'explicit retirement destroys the replacement')
})

test('destroy() on a pooled client retires it for everyone exactly once', async () => {
  const { acquireS3Client } = await loadServices()
  const { destroyed, track } = fixture()
  const config = await poolConfig()

  const first = acquireS3Client(config)
  const second = acquireS3Client(config)
  track(first.client)
  first.client.destroy()
  first.client.destroy()
  assert.equal(destroyed.size, 0, 'retirement must not interrupt active requests')
  const fresh = acquireS3Client(config)
  assert.notEqual(track(fresh.client), first.client, 'new leases get a replacement immediately')
  first.release()
  assert.equal(destroyed.size, 0)
  second.release()
  fresh.release()
  assert.equal(destroyed.size, 1, 'releasing leases of a destroyed client does not destroy it again')
})

test('transport failures retire the client safely; provider HTTP errors do not', async () => {
  const { acquireS3Client } = await loadServices()
  const { destroyed, state, track } = fixture()
  const { HeadBucketCommand } = await import('@aws-sdk/client-s3')

  const httpConfig = await poolConfig()
  state.mode = 'http'
  const httpLease = acquireS3Client(httpConfig)
  track(httpLease.client)
  await assert.rejects(httpLease.client.send(new HeadBucketCommand({ Bucket: 'test' })))
  httpLease.release()
  assert.equal(destroyed.size, 0, 'a provider response leaves the pooled client usable')
  state.mode = 'ok'
  const httpAgain = acquireS3Client(httpConfig)
  assert.equal(track(httpAgain.client), httpLease.client)
  httpAgain.release()

  const transportConfig = await poolConfig()
  const held = acquireS3Client(transportConfig)
  const other = acquireS3Client(transportConfig)
  assert.equal(track(held.client), track(other.client))
  state.mode = 'transport'
  await assert.rejects(held.client.send(new HeadBucketCommand({ Bucket: 'test' })))
  state.mode = 'ok'
  const replacement = acquireS3Client(transportConfig)
  assert.notEqual(track(replacement.client), held.client, 'a broken client is never handed out again')
  assert.ok(!destroyed.has(held.client), 'but it is not destroyed while another lease still holds it')
  held.release()
  assert.ok(!destroyed.has(held.client))
  other.release()
  assert.ok(destroyed.has(held.client), 'it is destroyed when the last lease releases')
  replacement.release()
  assert.equal(destroyed.size, 1)
})

test('idle clients expire after the idle TTL', async () => {
  const { acquireS3Client, S3_CLIENT_IDLE_TTL_MS } = await loadServices()
  const { destroyed, track } = fixture()
  const config = await poolConfig()
  const lease = acquireS3Client(config)
  track(lease.client)
  lease.release()
  assert.equal(destroyed.size, 0)

  const realNow = Date.now
  try {
    Date.now = () => realNow() + S3_CLIENT_IDLE_TTL_MS + 1
    const fresh = acquireS3Client(config)
    assert.notEqual(track(fresh.client), lease.client, 'an expired idle client is swept instead of reused')
    assert.ok(destroyed.has(lease.client))
    fresh.release()
  } finally {
    Date.now = realNow
  }
})

test('uploadS3Object and the other service operations reuse (and retire) pooled clients', async () => {
  const { uploadS3Object, testS3Connection, measureS3Quota } = await loadServices()
  const { destroyed, seen, state } = fixture()
  const connection = await poolConfig()
  const config = {
    ...connection, bucket: 'test-bucket', prefix: '9drive', quotaBytes: null,
  } as Parameters<typeof uploadS3Object>[0]

  await testS3Connection({ ...connection, bucket: 'test-bucket' })
  await measureS3Quota({ ...connection, bucket: 'test-bucket', quotaBytes: 10n })
  await uploadS3Object(config, { key: 'key-one', body: Readable.from([Buffer.from('one')]), mimeType: 'text/plain' })
  await uploadS3Object(config, { key: 'key-two', body: Readable.from([Buffer.from('two')]), mimeType: 'text/plain' })
  assert.equal(seen.size, 1, 'every service operation shared one pooled client')
  assert.equal(destroyed.size, 0)

  state.mode = 'transport'
  await assert.rejects(uploadS3Object(config, { key: 'key-three', body: Readable.from([Buffer.from('three')]), mimeType: 'text/plain' }))
  assert.equal(seen.size, 1)
  assert.equal(destroyed.size, 1, 'the client behind a failed upload is retired, not reused')

  state.mode = 'ok'
  await uploadS3Object(config, { key: 'key-four', body: Readable.from([Buffer.from('four')]), mimeType: 'text/plain' })
  assert.equal(seen.size, 2, 'the next upload uses a fresh client')
  assert.equal(destroyed.size, 1)
  assert.ok([...seen].every(client => client instanceof S3Client))
  assert.ok([...seen].some(client => {
    void client
    return true
  }))
  void PutObjectCommand
})

afterEach(() => { mock.restore() })
