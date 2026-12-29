import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { stageVerifiedRecoverySource } from '../src/modules/recovery/staged-source.js'

const bytes = Buffer.from('verified bytes')
const digest = createHash('sha256').update(bytes).digest('hex')
const source = { size: BigInt(bytes.length), mimeType: 'application/octet-stream',
  open: async () => Readable.from([bytes.subarray(0, 6), bytes.subarray(6)]) }

test('staging streams verified bytes and exposes only valid ranges', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-source-'))
  try {
    const destination = join(dir, 'source')
    const asset = await stageVerifiedRecoverySource(source, { destination, digest, signal: new AbortController().signal })
    const chunks: Buffer[] = []
    for await (const chunk of await asset.open(1n, 3n)) chunks.push(chunk)
    assert.equal(Buffer.concat(chunks).toString(), 'eri')
    await assert.rejects(asset.open(0n, asset.size))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a truncated or different provider object is not a damaged-media candidate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-source-'))
  try {
    const destination = join(dir, 'source')
    const options = { destination, digest, signal: new AbortController().signal }
    await assert.rejects(stageVerifiedRecoverySource({ ...source, size: source.size + 1n }, options), { code: 'INCOMPLETE_TRANSFER' })
    await assert.rejects(readFile(destination), { code: 'ENOENT' })
    await assert.rejects(stageVerifiedRecoverySource(source, { ...options, digest: '0'.repeat(64) }), { code: 'SOURCE_CHANGED' })
    await assert.rejects(readFile(destination), { code: 'ENOENT' })
    await writeFile(destination, 'existing')
    await assert.rejects(stageVerifiedRecoverySource(source, options), { code: 'EEXIST' })
    assert.equal(await readFile(destination, 'utf8'), 'existing')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
