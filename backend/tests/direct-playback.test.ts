import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

async function loadServices() {
  const { encryptText } = await import('../src/utils/crypto.js')
  const { prisma } = await import('../src/config/prisma.js')
  const direct = await import('../src/modules/renditions/direct.js')
  const config = {
    id: 's3-config',
    userId: 'owner',
    connectedAccountId: 'account',
    name: 'S3',
    bucket: 'test-bucket',
    region: 'us-east-1',
    endpoint: 'https://s3.example.test',
    forcePathStyle: true,
    accessKeyIdEncrypted: encryptText('test-access-key'),
    secretAccessKeyEncrypted: encryptText('test-secret-key'),
    quotaBytes: null,
    prefix: '9drive',
    status: 'active',
  }
  return { ...direct, prisma, config, encryptText }
}

const video = {
  id: 'file-1',
  userId: 'owner',
  connectedAccountId: 'account',
  provider: 's3',
  providerFileId: '9drive/owner/file-1/movie.mp4',
  name: 'movie.mp4',
  mimeType: 'video/mp4',
  sizeBytes: 1024n,
  status: 'active',
  deletedAt: null,
} as Parameters<Awaited<ReturnType<typeof loadServices>>['directPlaybackUrl']>[0]

function saveEnv(t: TestContext, name: string) {
  const before = process.env[name]
  t.after(() => {
    if (before === undefined) delete process.env[name]
    else process.env[name] = before
  })
}

function enableDirect(t: TestContext) {
  const names = ['S3_DIRECT_PLAYBACK_ENABLED', 'S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST', 'S3_DIRECT_PLAYBACK_TTL_SECONDS']
  for (const name of names) saveEnv(t, name)
  process.env.S3_DIRECT_PLAYBACK_ENABLED = 'true'
  process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST = 'https://s3.example.test'
  delete process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS
}

async function withConfig(t: TestContext, getConfig: () => unknown) {
  const { prisma } = await loadServices()
  const original = Reflect.get(prisma.s3StorageConfig, 'findFirstOrThrow')
  let calls = 0
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async (args: unknown) => {
    calls++
    assert.deepEqual(args, { where: { connectedAccountId: 'account', status: 'active' } })
    return getConfig()
  })
  t.after(() => { Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', original) })
  return () => calls
}

test('directPlaybackUrl is disabled by default and on non-true flags', async (t) => {
  const { directPlaybackUrl, config } = await loadServices()
  const calls = await withConfig(t, () => config)
  saveEnv(t, 'S3_DIRECT_PLAYBACK_ENABLED')
  saveEnv(t, 'S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST')
  saveEnv(t, 'S3_DIRECT_PLAYBACK_TTL_SECONDS')
  delete process.env.S3_DIRECT_PLAYBACK_ENABLED
  process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST = 'https://s3.example.test'
  assert.equal(await directPlaybackUrl(video), undefined)
  process.env.S3_DIRECT_PLAYBACK_ENABLED = 'yes'
  assert.equal(await directPlaybackUrl(video), undefined)
  assert.equal(calls(), 0)
})

test('directPlaybackUrl signs an allowlisted HTTPS S3 GET with a short expiry', async (t) => {
  const { directPlaybackUrl, config } = await loadServices()
  enableDirect(t)
  process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS = '120'
  const calls = await withConfig(t, () => config)

  const signed = await directPlaybackUrl(video)
  assert.ok(signed)
  const url = new URL(signed)
  assert.equal(url.protocol, 'https:')
  assert.equal(url.hostname, 's3.example.test')
  assert.equal(url.pathname, '/test-bucket/9drive/owner/file-1/movie.mp4')
  assert.equal(url.searchParams.get('X-Amz-Expires'), '120')
  assert.ok(url.searchParams.get('X-Amz-Credential')?.startsWith('test-access-key/'))
  assert.ok(url.searchParams.has('X-Amz-Signature'))
  assert.equal(signed.includes('test-secret-key'), false)
  assert.equal(calls(), 1)
})

test('directPlaybackUrl rejects non-video, non-S3, inactive and missing files without loading config', async (t) => {
  const { directPlaybackUrl, config } = await loadServices()
  enableDirect(t)
  const calls = await withConfig(t, () => config)
  for (const ineligible of [
    { ...video, mimeType: 'image/jpeg' },
    { ...video, mimeType: 'application/pdf' },
    { ...video, mimeType: '' },
    { ...video, provider: 'google_drive' },
    { ...video, status: 'deleted' },
    { ...video, deletedAt: new Date() },
    { ...video, connectedAccountId: '' },
    { ...video, providerFileId: '' },
  ]) {
    assert.equal(await directPlaybackUrl(ineligible as typeof video), undefined)
  }
  assert.equal(calls(), 0)
})

test('directPlaybackUrl fails closed when the endpoint allowlist is missing or invalid', async (t) => {
  const { directPlaybackUrl, config } = await loadServices()
  const calls = await withConfig(t, () => config)
  for (const allowlist of [
    undefined,
    '',
    ',,',
    'http://s3.example.test',
    'https://s3.example.test/some/path',
    'https://s3.example.test?x=1',
    'https://user:pass@s3.example.test',
    'https://s3.example.test,http://other.example.test',
    'not-a-url',
  ]) {
    enableDirect(t)
    if (allowlist === undefined) delete process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST
    else process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST = allowlist
    assert.equal(await directPlaybackUrl(video), undefined, String(allowlist))
  }
  assert.equal(calls(), 0)
})

test('directPlaybackUrl rejects unallowlisted, non-HTTPS and malformed storage endpoints', async (t) => {
  const { directPlaybackUrl, config } = await loadServices()
  enableDirect(t)
  for (const endpoint of [
    'https://evil.example.test',
    'http://s3.example.test',
    'https://user:pass@s3.example.test',
    'https://s3.example.test?x=1',
    'not a url',
  ]) {
    await withConfig(t, () => ({ ...config, endpoint }))
    assert.equal(await directPlaybackUrl(video), undefined, endpoint)
  }
})

test('directPlaybackUrl verifies the signed URL host and validates expiry bounds', async (t) => {
  const { directPlaybackUrl, config } = await loadServices()
  enableDirect(t)
  await withConfig(t, () => ({ ...config, endpoint: null, forcePathStyle: false }))
  process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST = 'https://s3.us-east-1.amazonaws.com'
  const aws = await directPlaybackUrl(video)
  assert.ok(aws)
  const awsUrl = new URL(aws)
  assert.equal(awsUrl.protocol, 'https:')
  assert.equal(awsUrl.hostname, 'test-bucket.s3.us-east-1.amazonaws.com')
  assert.equal(awsUrl.pathname, '/9drive/owner/file-1/movie.mp4')
  assert.equal(awsUrl.searchParams.get('X-Amz-Expires'), '300')

  process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST = 'https://s3.us-west-2.amazonaws.com'
  assert.equal(await directPlaybackUrl(video), undefined)

  process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST = 'https://s3.example.test'
  await withConfig(t, () => config)
  process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS = '999999'
  const capped = await directPlaybackUrl(video)
  assert.ok(capped)
  assert.equal(new URL(capped).searchParams.get('X-Amz-Expires'), '900')

  for (const invalid of ['0', '-1', 'abc', '1.5']) {
    process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS = invalid
    assert.equal(await directPlaybackUrl(video), undefined, invalid)
  }
})

test('directPlaybackUrl fails closed on config lookup or credential failures', async (t) => {
  const { directPlaybackUrl, config } = await loadServices()
  enableDirect(t)
  await withConfig(t, () => { throw new Error('database unavailable') })
  assert.equal(await directPlaybackUrl(video), undefined)

  await withConfig(t, () => ({ ...config, secretAccessKeyEncrypted: 'broken' }))
  assert.equal(await directPlaybackUrl(video), undefined)
})
