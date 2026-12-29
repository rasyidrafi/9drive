import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { checkRecoverySandbox, runRecoveryDecoder } from '../src/modules/recovery/sandbox.js'

const available = spawnSync('/usr/bin/bwrap', ['--unshare-all', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib64', '/lib64', '--', '/usr/bin/true']).status === 0
const bytes = Buffer.from('P6\n1 1\n255\n\x01\x02\x03', 'latin1')
const asset = { size: BigInt(bytes.length), mimeType: 'application/octet-stream', open: async () => Readable.from([bytes]) }
const args = ['-format_whitelist', 'ppm_pipe', '-codec_whitelist', 'ppm', '-f', 'ppm_pipe', '-i', 'pipe:0', '-show_entries', 'stream=width,height', '-of', 'json']

test.skipIf(!available)('recovery decoder reads the complete pipe inside its restricted sandbox', async () => {
  await checkRecoverySandbox(AbortSignal.timeout(5000))
  const result = await runRecoveryDecoder({ program: 'ffprobe', args, asset, signal: AbortSignal.timeout(5000), outputLimit: 4096 })
  assert.deepEqual(JSON.parse(result.stdout).streams, [{ width: 1, height: 1 }])
  assert.equal(result.digest, createHash('sha256').update(bytes).digest('hex'))
})

test('unscoped decode cannot start', async () => {
  await assert.rejects(runRecoveryDecoder({ program: 'ffprobe', args: ['-i', 'file:/source'], asset,
    signal: AbortSignal.timeout(5000), outputLimit: 4096 }), /allowlisted/)
})
