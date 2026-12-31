import { onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = await import('../src/config/prisma.js')
const { encryptText } = await import('../src/utils/crypto.js')
const { createPreviewToken } = await import('../src/modules/files/file-route-preview.js')
const { renditionVersion } = await import('../src/modules/renditions/queue.js')

const file = {
  id: 'file-1',
  userId: 'owner',
  connectedAccountId: 'account',
  provider: 's3',
  providerFileId: 'drive/owner/file-1/source.mp4',
  name: 'source.mp4',
  mimeType: 'video/mp4',
  sizeBytes: 1024n,
  checksum: '"abc"',
  pendingSha256: null as string | null,
  status: 'active',
  deletedAt: null,
  animationDelaysMs: null,
}

const s3Config = {
  id: 's3-config',
  userId: 'owner',
  connectedAccountId: 'account',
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

async function setup(manifest: Record<string, unknown>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'preview-token-test-'))
  const version = renditionVersion(file as never)
  const directory = path.join(root, 'artifacts', version)
  await mkdir(directory, { recursive: true })
  if (typeof manifest.hls === 'string') await writeFile(path.join(directory, manifest.hls), '#EXTM3U\n')
  if (typeof manifest.remux === 'string') await writeFile(path.join(directory, manifest.remux), 'video')
  await writeFile(path.join(directory, '.manifest.json'), JSON.stringify({
    version, bytes: 1, publishedAt: Date.now(), account: 'account', queueMs: 0, renderMs: 0, ...manifest,
  }))
  process.env.RENDITION_ROOT = root
  const beforeAllowlist = process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST
  const beforeTtl = process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS
  process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST = 'https://s3.example.test'
  delete process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS
  const originalFile = Reflect.get(prisma.file, 'findFirstOrThrow')
  Reflect.set(prisma.file, 'findFirstOrThrow', async () => ({ ...file, pendingSha256: file.pendingSha256 }) as never)
  const originalConfig = Reflect.get(prisma.s3StorageConfig, 'findFirstOrThrow')
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => s3Config as never)
  onTestFinished(async () => {
    Reflect.set(prisma.file, 'findFirstOrThrow', originalFile)
    Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', originalConfig)
    delete process.env.RENDITION_ROOT
    if (beforeAllowlist === undefined) delete process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST
    else process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST = beforeAllowlist
    if (beforeTtl === undefined) delete process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS
    else process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS = beforeTtl
    file.pendingSha256 = null
    await rm(root, { recursive: true, force: true })
  })
  return version
}

function response() {
  let status = 0
  let body: Record<string, unknown> | undefined
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    status(value: number) { status = value; return res },
    set() { return res },
    json(value: Record<string, unknown>) { body = value; return res },
  })
  return {
    res: res as never,
    read: () => ({ status, body }),
    close: () => { res.destroyed = true; res.emit('close') },
  }
}

test('preview token auto skips the optional direct HEAD for published HLS playback', async () => {
  await setup({ state: 'ready', hls: 'master.m3u8' })
  const send = spyOn(S3Client.prototype, 'send').mockImplementation((async () => {
    assert.fail('HLS preview token must not issue an optional direct HEAD')
  }) as never)
  onTestFinished(() => send.mockRestore())
  const out = response()
  await createPreviewToken({
    params: { id: file.id }, user: { id: 'owner', sessionId: 'session' }, query: { direct: 'auto' },
  } as never, out.res)
  const result = out.read()
  assert.equal(result.status, 201)
  assert.match(String(result.body?.path), /^\/files\/preview\//)
  assert.equal(result.body?.directUrl, undefined)
  assert.equal(result.body?.directExpiresAt, undefined)
})

test('preview token auto returns direct playback and actual expiry for safe-original playback', async () => {
  await setup({ state: 'original', safeOriginal: true })
  const send = spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown) => {
    assert.ok(command instanceof HeadObjectCommand)
    return { ETag: '"abc123"' }
  }) as never)
  onTestFinished(() => send.mockRestore())
  const out = response()
  await createPreviewToken({
    params: { id: file.id }, user: { id: 'owner', sessionId: 'session' }, query: { direct: 'auto' },
  } as never, out.res)
  const result = out.read()
  assert.equal(result.status, 201)
  assert.ok(typeof result.body?.directUrl === 'string')
  const url = new URL(String(result.body.directUrl))
  assert.equal(url.protocol, 'https:')
  assert.equal(url.hostname, 's3.example.test')
  assert.equal(Number(url.searchParams.get('X-Amz-Expires')), 300)
  const date = url.searchParams.get('X-Amz-Date') ?? ''
  const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`
  assert.equal(result.body?.directExpiresAt, Date.parse(iso) + 300_000)
  assert.equal(send.mock.calls.length, 1)
})

test('legacy preview token keeps returning directUrl for published playback', async () => {
  await setup({ state: 'ready', hls: 'master.m3u8' })
  const send = spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown) => {
    assert.ok(command instanceof HeadObjectCommand)
    return { ETag: '"abc123"' }
  }) as never)
  onTestFinished(() => send.mockRestore())
  const out = response()
  await createPreviewToken({
    params: { id: file.id }, user: { id: 'owner', sessionId: 'session' }, query: {},
  } as never, out.res)
  const result = out.read()
  assert.equal(result.status, 201)
  assert.ok(typeof result.body?.directUrl === 'string')
  assert.equal(send.mock.calls.length, 1)
})

test('restricted preview token never performs direct playback lookup', async () => {
  file.pendingSha256 = 'pending-hash'
  await setup({ state: 'original', safeOriginal: true })
  const send = spyOn(S3Client.prototype, 'send').mockImplementation((async () => {
    assert.fail('restricted preview must not issue a direct HEAD')
  }) as never)
  onTestFinished(() => send.mockRestore())
  const out = response()
  await createPreviewToken({
    params: { id: file.id }, user: { id: 'owner', sessionId: 'session' }, query: {},
  } as never, out.res)
  const result = out.read()
  assert.equal(result.status, 201)
  assert.equal(result.body?.directUrl, undefined)
})


test('closing the preview token response cancels its in-flight HEAD and does not issue a token', async () => {
  await setup({ state: 'original', safeOriginal: true })
  const out = response()
  const send = spyOn(S3Client.prototype, 'send').mockImplementation((async (_command: unknown, options: { abortSignal: AbortSignal }) => {
    assert.equal(options.abortSignal.aborted, false)
    out.close()
    assert.equal(options.abortSignal.aborted, true)
    options.abortSignal.throwIfAborted()
  }) as never)
  onTestFinished(() => send.mockRestore())
  await createPreviewToken({
    params: { id: file.id }, user: { id: 'owner', sessionId: 'session' }, query: { direct: 'auto' },
  } as never, out.res)
  assert.equal(send.mock.calls.length, 1)
  assert.deepEqual(out.read(), { status: 0, body: undefined })
})
