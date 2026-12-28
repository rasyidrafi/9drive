import { beforeEach, jest, mock, test } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

let outcome: unknown = { id: 'remote', trashed: false }
let calls = 0
let releases = 0
let authError: unknown
let pending = false
let signal: AbortSignal | undefined
const request = async (_input?: unknown, options?: { signal?: AbortSignal; abortSignal?: AbortSignal }) => {
  calls++
  signal = options?.signal ?? options?.abortSignal
  if (pending) return await new Promise<never>(() => {})
  if (outcome instanceof Error) throw outcome
  return { data: outcome }
}
mock.module('../src/modules/s3/s3.service.js', () => ({
  getS3ConfigForAccount: async () => ({ bucket: 'bucket' }),
  acquireS3Client: () => ({ client: { send: request }, release: () => { releases++ } }),
}))
mock.module('../src/modules/google/google.service.js', () => ({ getAuthedGoogleClient: async () => { if (authError) throw authError; return {} } }))
mock.module('../src/modules/google/google-sdk.js', () => ({ google: { drive: () => ({ files: { get: request } }) } }))

const { prisma } = require('../src/config/prisma.js')
const { getFileAvailability } = require('../src/modules/files/file-route-availability.js')
let file: any
let reads: any[]
let disappear: boolean
Reflect.set(prisma.file, 'findFirst', async (args: any) => {
  reads.push(args)
  return reads.length === 1 ? file : disappear ? null : { id: 'file' }
})
beforeEach(() => {
  file = { id: 'file', userId: 'owner', provider: 's3', providerFileId: 'remote', connectedAccountId: 'account', connectedAccount: {} }
  reads = []
  disappear = false
  calls = 0
  releases = 0
  authError = undefined
  pending = false
  signal = undefined
  outcome = { id: 'remote', trashed: false }
})
async function run() {
  let status = 200
  let cache = ''
  const res = Object.assign(new EventEmitter(), {
    set(_name: string, value: string) { cache = value; return this }, vary() { return this },
    status(value: number) { status = value; return this }, json(body: unknown) { return body },
  })
  const body = await getFileAvailability({ user: { id: 'owner' }, params: { id: 'file' } }, res)
  return { status, body, cache }
}

test('S3 checks metadata, treats missing as unavailable and preserves other errors', async () => {
  assert.deepEqual(await run(), { status: 200, body: { available: true }, cache: 'private, no-store' })
  assert.equal(releases, 1)
  assert.equal(reads[0].where.user.status, 'active')
  assert.equal(reads[0].where.connectedAccount.status, 'connected')
  reads = []
  outcome = Object.assign(new Error(), { name: 'NotFound', $metadata: { httpStatusCode: 404 } })
  assert.deepEqual((await run()).body, { available: false })
  reads = []
  outcome = Object.assign(new Error(), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } })
  assert.equal((await run()).status, 503)
  reads = []
  outcome = Object.assign(new Error(), { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } })
  assert.equal((await run()).status, 503)
})

test('Google metadata distinguishes missing or trashed from provider errors', async () => {
  file.provider = 'google_drive'
  assert.deepEqual((await run()).body, { available: true })
  reads = []; outcome = { id: 'remote', trashed: true }
  assert.deepEqual((await run()).body, { available: false })
  reads = []; outcome = Object.assign(new Error(), { response: { status: 404 }, config: { url: 'https://www.googleapis.com/drive/v3/files/remote' } })
  assert.deepEqual((await run()).body, { available: false })
  reads = []; outcome = Object.assign(new Error(), { response: { status: 404 }, config: { url: 'https://oauth2.googleapis.com/token' } })
  assert.equal((await run()).status, 503)
  reads = []; authError = Object.assign(new Error(), { code: 404 })
  assert.equal((await run()).status, 503)
  authError = undefined
  reads = []; outcome = Object.assign(new Error(), { code: 403 })
  assert.equal((await run()).status, 503)
  reads = []; outcome = {}
  assert.equal((await run()).status, 503)
  reads = []; outcome = { id: 'different', trashed: false }
  assert.equal((await run()).status, 503)
})

test('response close aborts a noncooperative probe without further reads or writes', async () => {
  file.provider = 'google_drive'
  pending = true
  const res = Object.assign(new EventEmitter(), {
    set() { return this }, vary() { return this }, status() { throw new Error('late status') },
    json() { throw new Error('late write') },
  })
  const result = getFileAvailability({ user: { id: 'owner' }, params: { id: 'file' } }, res)
  while (!signal) await Promise.resolve()
  res.emit('close')
  await result
  assert.equal(signal.aborted, true)
  assert.equal(reads.length, 1)
  assert.equal(res.listenerCount('close'), 0)
})

test('deadline bounds a noncooperative probe', async () => {
  file.provider = 'google_drive'
  pending = true
  jest.useFakeTimers()
  try {
    const result = run()
    while (!signal) await Promise.resolve()
    jest.advanceTimersByTime(10_000)
    assert.equal((await result).status, 503)
    assert.equal(signal.aborted, true)
  } finally {
    jest.useRealTimers()
  }
})

test('does not probe inaccessible files and revalidates after the provider call', async () => {
  file = null
  assert.equal((await run()).status, 404)
  assert.equal(calls, 0)
  reads = []
  file = { id: 'file', userId: 'owner', provider: 's3', providerFileId: 'remote', connectedAccountId: 'account', connectedAccount: {} }
  disappear = true
  assert.equal((await run()).status, 404)
  assert.equal(reads[1].where.providerFileId, 'remote')
})
