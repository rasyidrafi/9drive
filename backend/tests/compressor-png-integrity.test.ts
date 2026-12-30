import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { missingPngEnd } from '../src/modules/compressor/png-integrity.js'

test('a truncated PNG is rejected rather than replaced with a repaired copy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'png-integrity-'))
  try {
    const input = join(dir, 'input')
    const header = Buffer.from('89504e470d0a1a0a', 'hex')
    await writeFile(input, header)
    assert.equal(await missingPngEnd(input), true)
    await writeFile(input, Buffer.concat([header, Buffer.from('0000000049454e44ae426082', 'hex')]))
    assert.equal(await missingPngEnd(input), false)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
