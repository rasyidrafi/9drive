import { onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'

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
  // WHY: Direct signing now HEADs the object first; default to a usable ETag so
  // WHY: signing tests stay hermetic. ETag-failure tests override this stub.
  const send = spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown) => {
    assert.ok(command instanceof HeadObjectCommand)
    return { ETag: '"abc123"' }
  }) as never)
  onTestFinished(() => send.mockRestore())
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

function saveEnv(name: string) {
  const before = process.env[name]
  onTestFinished(() => {
    if (before === undefined) delete process.env[name]
    else process.env[name] = before
  })
}

function configurePlayback() {
  const names = ['S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST', 'S3_DIRECT_PLAYBACK_TTL_SECONDS']
  for (const name of names) saveEnv(name)
  process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST = 'https://s3.example.test'
  delete process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS
}

async function withConfig(getConfig: () => unknown) {
  const { prisma } = await loadServices()
  const original = Reflect.get(prisma.s3StorageConfig, 'findFirstOrThrow')
  let calls = 0
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async (args: unknown) => {
    calls++
    assert.deepEqual(args, { where: {
      connectedAccountId: 'account', status: 'active', userId: 'owner',
      connectedAccount: { userId: 'owner', provider: 's3', status: 'connected' },
    } })
    return getConfig()
  })
  onTestFinished(() => { Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', original) })
  return () => calls
}

function signedExpiry(url: URL) {
  const date = url.searchParams.get('X-Amz-Date') ?? ''
  const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`
  return Date.parse(iso) + Number(url.searchParams.get('X-Amz-Expires')) * 1000
}

test('directPlayback reports actual signed expiry without extending the configured TTL', async () => {
  const { directPlayback, config } = await loadServices()
  configurePlayback()
  process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS = '120'
  await withConfig(() => config)
  const playback = await directPlayback(video)
  assert.ok(playback)
  const url = new URL(playback.url)
  assert.equal(Number(url.searchParams.get('X-Amz-Expires')), 120)
  assert.equal(playback.expiresAt, signedExpiry(url))
})

test('directPlayback aborts the provider HEAD when the caller cancels', async () => {
  const { directPlayback, config } = await loadServices()
  configurePlayback()
  await withConfig(() => config)
  let headSignal: AbortSignal | undefined
  const send = spyOn(S3Client.prototype, 'send').mockImplementation((async (_command: unknown, options?: { abortSignal?: AbortSignal }) => {
    headSignal = options?.abortSignal
    return await new Promise((_resolve, reject) => {
      options?.abortSignal?.addEventListener('abort', () => reject(options.abortSignal?.reason), { once: true })
    })
  }) as never)
  try {
    const controller = new AbortController()
    const pending = directPlayback(video, { signal: controller.signal })
    while (headSignal === undefined) await Promise.resolve()
    controller.abort(new Error('cancelled'))
    assert.equal(await pending, undefined)
    assert.equal(headSignal.aborted, true)
  } finally {
    send.mockRestore()
  }
})

test('directPlaybackUrl signs an allowlisted HTTPS S3 GET with a short expiry', async () => {
  const { directPlaybackUrl, config } = await loadServices()
  configurePlayback()
  process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS = '120'
  const calls = await withConfig(() => config)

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

test('directPlaybackUrl rejects non-video, non-S3, inactive and missing files without loading config', async () => {
  const { directPlaybackUrl, config } = await loadServices()
  configurePlayback()
  const calls = await withConfig(() => config)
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

test('private video defaults to the registered HTTPS endpoint without an allowlist', async () => {
  const { directPlaybackUrl, config } = await loadServices()
  configurePlayback()
  delete process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST
  let endpoint: string | null = 'https://other.example.test:9443'
  await withConfig(() => ({ ...config, endpoint }))
  const signed = await directPlaybackUrl(video)
  assert.ok(signed)
  assert.equal(new URL(signed).origin, endpoint)
  for (endpoint of [null, 'http://other.example.test', 'https://user:pass@other.example.test']) {
    assert.equal(await directPlaybackUrl(video), undefined)
  }
})

test('directPlaybackUrl fails closed when the explicit endpoint allowlist is invalid', async () => {
  const { directPlaybackUrl, config } = await loadServices()
  const calls = await withConfig(() => config)
  for (const allowlist of [
    ',,',
    'http://s3.example.test',
    'https://s3.example.test/some/path',
    'https://s3.example.test?x=1',
    'https://user:pass@s3.example.test',
    'https://s3.example.test,http://other.example.test',
    'not-a-url',
  ]) {
    configurePlayback()
    process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST = allowlist
    assert.equal(await directPlaybackUrl(video), undefined, String(allowlist))
  }
  assert.equal(calls(), 0)
})

test('directPlaybackUrl rejects unallowlisted, non-HTTPS and malformed storage endpoints', async () => {
  const { directPlaybackUrl, config } = await loadServices()
  configurePlayback()
  for (const endpoint of [
    'https://evil.example.test',
    'http://s3.example.test',
    'https://user:pass@s3.example.test',
    'https://s3.example.test?x=1',
    'not a url',
  ]) {
    await withConfig(() => ({ ...config, endpoint }))
    assert.equal(await directPlaybackUrl(video), undefined, endpoint)
  }
})

test('directPlaybackUrl verifies the signed URL host and validates expiry bounds', async () => {
  const { directPlaybackUrl, config } = await loadServices()
  configurePlayback()
  await withConfig(() => ({ ...config, endpoint: null, forcePathStyle: false }))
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
  await withConfig(() => config)
  process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS = '999999'
  const capped = await directPlaybackUrl(video)
  assert.ok(capped)
  assert.equal(new URL(capped).searchParams.get('X-Amz-Expires'), '900')

  for (const invalid of ['0', '-1', 'abc', '1.5']) {
    process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS = invalid
    assert.equal(await directPlaybackUrl(video), undefined, invalid)
  }
})

test('directPlaybackUrl fails closed when the provider returns no usable ETag', async () => {
  const { directPlaybackUrl, config } = await loadServices()
  configurePlayback()
  await withConfig(() => config)
  for (const etag of ['""', '', undefined]) {
    const send = spyOn(S3Client.prototype, 'send').mockImplementation((async () => ({ ETag: etag })) as never)
    try {
      assert.equal(await directPlaybackUrl(video), undefined, String(etag))
    } finally {
      send.mockRestore()
    }
  }
  const failing = spyOn(S3Client.prototype, 'send').mockImplementation(async () => { throw new Error('head failed') })
  try {
    assert.equal(await directPlaybackUrl(video), undefined)
  } finally {
    failing.mockRestore()
  }
})

test('directPlaybackUrl fails closed on config lookup or credential failures', async () => {
  const { directPlaybackUrl, config } = await loadServices()
  configurePlayback()
  await withConfig(() => { throw new Error('database unavailable') })
  assert.equal(await directPlaybackUrl(video), undefined)

  await withConfig(() => ({ ...config, secretAccessKeyEncrypted: 'broken' }))
  assert.equal(await directPlaybackUrl(video), undefined)
})
