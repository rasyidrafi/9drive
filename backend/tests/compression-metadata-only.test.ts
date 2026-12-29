import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const source = (name: string) => readFile(new URL(`../src/modules/compression/${name}.ts`, import.meta.url), 'utf8')

test('compression server does not read object bytes or accept unvalidated completion', async () => {
  for (const name of ['transfer', 'publication', 'recovery-retry', 'provider', 's3', 's3-multipart']) {
    const text = await source(name)
    assert.doesNotMatch(text, /store\.read\s*\(|s3\.read\s*\(|\.append\s*\(|function (?:read|append|appendChunk|appendPart)\s*\(/)
  }
  const route = await source('worker.routes')
  assert.match(route, /TRUSTED_COMPRESSION_WORKER_ID/)
  assert.match(route, /z\.strictObject\(\{ sourceDigest: digest, outputDigest: digest, repaired: z\.boolean\(\), normalized: z\.boolean\(\), partialFrames: partialFrames\.optional\(\) \}\)/)
  assert.match(route, /handoffValidated\(job, \{ \.\.\.proof, credentialHash \}\)/)
  assert.match(await source('publication'), /COMPRESSION_SOURCE_HASH_REQUIRED/)
  assert.match(await source('recovery-retry'), /reopenConfirmedJob\(job\)/)
})
