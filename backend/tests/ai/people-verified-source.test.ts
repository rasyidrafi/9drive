import { mock, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = require('../../src/config/prisma.js')
const { sourceVersion } = require('../../src/modules/media/version.js')
const artifact = require('../../src/modules/s3/direct-artifact.js')
const restrictions = require('../../src/modules/verification/restrictions.js')
let signed = 0
let verified = 0
mock.module('../../src/modules/s3/direct-artifact.js', () => ({ ...artifact,
  verifyArtifactHead: async () => { verified++ },
  signArtifactGet: async (_file: unknown, options: any) => {
    // signArtifactGet now verifies the stored generation before issuing a ticket.
    verified++
    signed++
    assert.equal(options.digest, 'a'.repeat(64))
    return 'https://s3.example.test/signed'
  },
}))
mock.module('../../src/modules/verification/restrictions.js', () => ({ ...restrictions, assertOriginalPreviewAllowed: async () => {} }))
const { processingSource, serveProviderInput, registerPreviewCheck, discardPreviewCheck } = require('../../src/modules/workers/processing-source.js')
const id = '11111111-2222-4333-8444-555555555555'
const job = { id, task: 'people.thumbnail', userId: 'owner', inputBytes: 12n, leaseExpiresAt: new Date(Date.now() + 60000) }

async function workspace(run: (dir: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'people-source-'))
  const previous = process.env.RENDITION_ROOT
  process.env.RENDITION_ROOT = root
  const dir = join(root, 'processing-v2', id)
  await mkdir(dir, { recursive: true })
  try { await run(dir) } finally {
    discardPreviewCheck(id)
    if (previous === undefined) delete process.env.RENDITION_ROOT
    else process.env.RENDITION_ROOT = previous
    await rm(root, { recursive: true, force: true })
  }
}

test('missing source metadata defers and never emits a provider response', async () => {
  await workspace(async () => {
    registerPreviewCheck(id, async () => {})
    assert.equal(await processingSource(job), null)
    let sent = false
    const response = { set: () => { sent = true; throw new Error('unexpected response') } }
    assert.equal(await serveProviderInput(response, { job, check: async () => {} }), false)
    assert.equal(sent, false)
  })
})

test('missing or revoked preview lease fails closed even when metadata is missing', async () => {
  await workspace(async () => {
    await assert.rejects(processingSource(job))
    registerPreviewCheck(id, async () => { throw new Error('lease lost') })
    await assert.rejects(processingSource(job), /lease lost/)
    registerPreviewCheck(id, async () => { discardPreviewCheck(id) })
    await assert.rejects(processingSource(job))
  })
})

test('malformed preview references and original inputs cannot be offered to thumbnail workers', async () => {
  await workspace(async dir => {
    registerPreviewCheck(id, async () => {})
    const version = 'a'.repeat(64)
    for (const reference of [
      { id: 'file', version, etag: 'original-etag' },
      { id: 'file', version, preview: { key: 'original-object', bytes: 12, digest: version, mime: 'image/webp' } },
    ]) {
      await writeFile(join(dir, 'source.json'), JSON.stringify(reference))
      await assert.rejects(processingSource(job))
    }
  })
})


test('valid preview tickets verify, sign and recheck the lease before issuing a direct URL', async () => {
  await workspace(async dir => {
    signed = 0; verified = 0
    const file = { id: 'file', userId: 'owner', provider: 's3', providerFileId: 'original',
      connectedAccountId: 'account', checksum: null, sizeBytes: 900n, mimeType: 'image/jpeg',
      connectedAccount: { id: 'account', userId: 'owner', provider: 's3', status: 'connected' } }
    Reflect.set(prisma.file, 'findFirst', async () => file)
    const digest = 'a'.repeat(64)
    const preview = { key: `.9drive-private/processing/${id}/frame-0.webp/${digest}`, bytes: 12, digest, mime: 'image/webp' }
    await writeFile(join(dir, 'source.json'), JSON.stringify({ id: file.id, version: sourceVersion(file), preview }))
    let checks = 0
    registerPreviewCheck(id, async () => { checks++ })
    let headers: any
    let payload: any
    const response = { set(value: any) { headers = value; return this }, json(value: any) { payload = value } }
    assert.equal(await serveProviderInput(response, { job, check: async () => {} }), true)
    assert.equal(verified, 1)
    assert.equal(signed, 1)
    assert.ok(checks >= 2)
    assert.deepEqual(payload, { url: 'https://s3.example.test/signed' })
    assert.equal(headers['Cache-Control'], 'private, no-store')
    assert.equal(headers['X-9Drive-Input'], 's3')

    payload = undefined
    registerPreviewCheck(id, async () => {})
    await assert.rejects(serveProviderInput(response, { job, check: async () => { throw new Error('lease revoked') } }), /lease revoked/)
    assert.equal(payload, undefined)
  })
})
