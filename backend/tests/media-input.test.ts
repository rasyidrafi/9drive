import { afterEach, mock, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Request, Response } from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = await import('../src/config/prisma.js')
const scheduler = await import('../src/modules/media/scheduler.js')
const leases = await import('../src/modules/media/scheduler-lease.js')
const source = await import('../src/modules/renditions/source.js')
const signed = await import('../src/modules/workers/signed-input.js')
const restrictions = await import('../src/modules/recovery/restrictions.js')
const recovered = await import('../src/modules/media/recovered-input.js')
const artifacts = await import('../src/modules/s3/direct-artifact.js')
const { serveInput } = await import('../src/modules/media/input.js')

const file = {
  id: 'file', userId: 'owner', connectedAccountId: 'account', provider: 's3', providerFileId: 'object',
  sizeBytes: 10n, mimeType: 'image/png', storageMimeType: null, checksum: null, status: 'active', deletedAt: null,
  connectedAccount: { id: 'account', userId: 'owner', provider: 's3', status: 'connected' },
}
const access = { worker: { id: 'worker', userId: 'owner' }, id: 'job', lease: 'lease' }
afterEach(() => mock.restore())

function fixture() {
  let etag: string | null = null
  const job = { id: 'job', userId: 'owner', fileId: 'file', task: 'image.thumbnail', sourceVersion: 'source',
    sourceEtag: null as string | null, leaseExpiresAt: new Date(Date.now() + 60_000), file }
  spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => await fn(prisma) as never)
  spyOn(prisma.file, 'findFirst').mockResolvedValue(file as never)
  const lease = spyOn(scheduler, 'checkLease').mockImplementation(async () => ({ ...job, sourceEtag: etag }) as never)
  spyOn(leases, 'databaseTime').mockResolvedValue(new Date())
  const update = spyOn(prisma.mediaJob, 'updateMany').mockImplementation((async (args: { data: { sourceEtag: string } }) => {
    etag = args.data.sourceEtag
    return { count: 1 }
  }) as unknown as typeof prisma.mediaJob.updateMany)
  const inspect = spyOn(source, 'inspectVersion').mockResolvedValue({ id: 'object', size: 10n, etag: '"version"',
    checksum: '"version"', mimeType: 'image/png' } as never)
  const sign = spyOn(signed, 'signedInput').mockResolvedValue({ url: 'https://storage.invalid/object', etag: '"version"' })
  const allowed = spyOn(restrictions, 'assertOriginalPreviewAllowed').mockResolvedValue(undefined)
  let output: unknown
  const response = { set: () => response, json: (value: unknown) => { output = value }, setHeader: () => response } as unknown as Response
  const request = { headers: { range: 'bytes=2-4' } } as Request
  return { job, lease, inspect, sign, update, allowed, response, request, output: () => output,
    setEtag: (value: string | null) => { etag = value } }
}

test('pins the inspected generation atomically to the live lease before signing', async () => {
  const f = fixture()
  await serveInput({ req: f.request, res: f.response }, access)
  assert.equal(f.sign.mock.calls[0][0].etag, '"version"')
  assert.equal(f.sign.mock.calls[0][0].range, 'bytes=2-4')
  assert.equal(f.lease.mock.calls.length, 3)
  assert.equal(f.allowed.mock.calls.length, 3)
  const where = f.update.mock.calls[0][0].where!
  assert.equal(where.workerId, access.worker.id)
  assert.ok(where.leaseHash)
  assert.deepEqual(where.OR, [{ sourceEtag: null }, { sourceEtag: '"version"' }])
  assert.deepEqual(f.output(), { url: 'https://storage.invalid/object', etag: '"version"' })
})

test('rejects a later changed object on the same lease before signing', async () => {
  const f = fixture()
  f.setEtag('"old"')
  await assert.rejects(serveInput({ req: f.request, res: f.response }, access), { code: 'MEDIA_SOURCE_CHANGED' })
  assert.equal(f.update.mock.calls.length, 0)
  assert.equal(f.sign.mock.calls.length, 0)
})

test('rejects a failed atomic pin without returning a ticket', async () => {
  const f = fixture()
  f.update.mockResolvedValueOnce({ count: 0 })
  await assert.rejects(serveInput({ req: f.request, res: f.response }, access), { code: 'MEDIA_SOURCE_CHANGED' })
  assert.equal(f.sign.mock.calls.length, 0)
})

test('rejects source or lease changes after signing', async () => {
  const f = fixture()
  f.lease.mockImplementationOnce(async () => f.job as never)
    .mockImplementationOnce(async () => f.job as never)
    .mockImplementationOnce(async () => ({ ...f.job, sourceEtag: '"version"', file: { ...file, providerFileId: 'new' } }) as never)
  await assert.rejects(serveInput({ req: f.request, res: f.response }, access), { code: 'MEDIA_SOURCE_CHANGED' })
  assert.equal(f.output(), undefined)
})

test('rechecks restrictions after signing', async () => {
  const f = fixture()
  f.allowed.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('preview revoked'))
  await assert.rejects(serveInput({ req: f.request, res: f.response }, access), /preview revoked/)
  assert.equal(f.output(), undefined)
})

test('never signs invalid ranges, unsupported providers, or failed inspections', async () => {
  const f = fixture()
  f.request.headers.range = 'bytes=99-100'
  await assert.rejects(serveInput({ req: f.request, res: f.response }, access), { code: 'MEDIA_INVALID_RANGE' })
  f.request.headers.range = 'bytes=0-1'
  f.lease.mockResolvedValueOnce({ ...f.job, file: { ...file, provider: 'google_drive' } } as never)
  await assert.rejects(serveInput({ req: f.request, res: f.response }, access), { code: 'MEDIA_DIRECT_INPUT_UNAVAILABLE' })
  f.inspect.mockRejectedValueOnce(new Error('source unavailable'))
  await assert.rejects(serveInput({ req: f.request, res: f.response }, access), /source unavailable/)
  assert.equal(f.sign.mock.calls.length, 0)
})

test('a repaired thumbnail binds ranges to the verified repair and refuses a changed publication', async () => {
  const f = fixture()
  f.setEtag(`recovery:${'a'.repeat(64)}:${'b'.repeat(64)}`)
  const asset = { key: '.9drive-private/recovery-v1/fixture', digest: 'b'.repeat(64), bytes: 22, mime: 'image/png' }
  const lookup = spyOn(recovered, 'pinnedRecoveryInput').mockResolvedValue(asset)
  const ticket = { url: 'https://storage.invalid/repaired', etag: '"verified"' }
  const sign = spyOn(artifacts, 'signArtifactInput').mockResolvedValue(ticket)
  f.request.headers.range = 'bytes=18-'
  await serveInput({ req: f.request, res: f.response }, access)
  assert.equal(sign.mock.calls[0][1].range, 'bytes=18-21')
  assert.equal(sign.mock.calls[0][1].key, asset.key)
  assert.equal(lookup.mock.calls.length, 2)
  assert.equal(f.sign.mock.calls.length, 0)
  assert.equal(f.inspect.mock.calls.length, 0)
  assert.deepEqual(f.output(), ticket)
  const second = fixture()
  second.setEtag(`recovery:${'a'.repeat(64)}:${'b'.repeat(64)}`)
  lookup.mockResolvedValueOnce(asset).mockRejectedValueOnce(new Error('revoked'))
  await assert.rejects(serveInput({ req: second.request, res: second.response }, access), /revoked/)
  assert.equal(second.output(), undefined)
  assert.equal(second.sign.mock.calls.length, 0)
})

test('storage generation rejection does not strand a valid thumbnail lease until expiry', async () => {
  const f = fixture()
  const { changed } = await import('../src/modules/renditions/source-provider.js')
  f.inspect.mockRejectedValueOnce(changed())
  await assert.rejects(serveInput({ req: f.request, res: f.response }, access), { status: 502, code: 'MEDIA_INPUT_UNAVAILABLE' })
  assert.equal(f.sign.mock.calls.length, 0)
  assert.equal(f.output(), undefined)
})
