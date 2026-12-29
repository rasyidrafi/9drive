import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkArtifactIntegrity } from '../src/modules/recovery/artifact-proof-cache.js'
import { cleanupRecoveryAttempts, openRecoveryArtifact, prepareRecoveryArtifact, reconcileRecoveryArtifacts, verifyRecoveryArtifact } from '../src/modules/recovery/artifacts.js'

async function* chunks(...values: string[]) {
  for (const value of values) yield Buffer.from(value)
}

test('prepares bounded private immutable versions and cleans expired attempts only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'recovery-artifacts-'))
  try {
    const signal = new AbortController().signal
    const result = await prepareRecoveryArtifact({ root, source: chunks('abc', 'def'), maxBytes: 6n, signal })
    assert.equal(result.outputBytes, 6n)
    assert.equal(result.digest, createHash('sha256').update('abcdef').digest('hex'))
    const directory = join(root, 'recovery-artifacts-v1')
    assert.equal((await stat(join(directory, result.artifactKey))).mode & 0o777, 0o400)
    const opened = await openRecoveryArtifact(root, result.artifactKey)
    try {
      assert.equal(await verifyRecoveryArtifact({ handle: opened.handle, expectedBytes: result.outputBytes, expectedDigest: result.digest, signal }), true)
      assert.equal(await verifyRecoveryArtifact({ handle: opened.handle, expectedBytes: result.outputBytes, expectedDigest: '0'.repeat(64), signal }), false)
      assert.equal((await opened.handle.readFile()).toString(), 'abcdef')
    } finally { await opened.handle.close() }
    await assert.rejects(openRecoveryArtifact(root, '../outside'))
    await assert.rejects(prepareRecoveryArtifact({ root, source: chunks('123', '4567'), maxBytes: 6n, signal }))
    assert.deepEqual(await readdir(directory), [result.artifactKey])
    const stale = `.attempt-${'a'.repeat(64)}`
    await writeFile(join(directory, stale), 'orphan')
    await utimes(join(directory, stale), new Date(0), new Date(0))
    assert.equal(await cleanupRecoveryAttempts({ root, olderThan: new Date(1000) }), 1)
    assert.deepEqual(await readdir(directory), [result.artifactKey])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('cancellation and source failure leave no artifacts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'recovery-artifacts-'))
  try {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(prepareRecoveryArtifact({ root, source: chunks('x'), maxBytes: 1n, signal: controller.signal }))
    async function* broken(): AsyncGenerator<Uint8Array> { yield Buffer.from('x'); throw new Error('failure') }
    await assert.rejects(prepareRecoveryArtifact({ root, source: broken(), maxBytes: 2n, signal: new AbortController().signal }))
    assert.deepEqual(await readdir(join(root, 'recovery-artifacts-v1')), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})


test('reconciliation retains referenced artifacts and the inode proof is invalidated on same-size changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'recovery-artifact-proof-'))
  try {
    const signal = new AbortController().signal
    const referenced = await prepareRecoveryArtifact({ root, source: chunks('abc'), maxBytes: 3n, signal })
    await prepareRecoveryArtifact({ root, source: chunks('def'), maxBytes: 3n, signal })
    const directory = join(root, 'recovery-artifacts-v1')
    const olderThan = new Date(Date.now() + 10_000)
    assert.equal(await reconcileRecoveryArtifacts({ root, olderThan, signal,
      isReferenced: async key => key === referenced.artifactKey }), 1)
    assert.deepEqual(await readdir(directory), [referenced.artifactKey])
    const path = join(directory, referenced.artifactKey)
    const opened = await openRecoveryArtifact(root, referenced.artifactKey)
    try {
      const proof = { handle: opened.handle, expectedDigest: referenced.digest, expectedBytes: referenced.outputBytes, signal }
      assert.equal(await checkArtifactIntegrity(proof), 'verified')
      assert.equal(await checkArtifactIntegrity(proof), 'verified')
      await chmod(path, 0o600)
      await writeFile(path, 'XYZ')
      await chmod(path, 0o400)
      assert.equal(await checkArtifactIntegrity(proof), 'invalid')
    } finally { await opened.handle.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})
