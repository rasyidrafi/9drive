import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import { compressImage } from '../src/modules/compressor/image.js'
import { validate } from '../src/modules/compression/validate.js'

// Synthetic 128x96 solid red SDR. heif-enc x265 -q 90 and FFmpeg libaom
// still-picture, 8-bit 4:2:0. No downloaded photos or camera metadata.
const fixtures = {
  heic: 'AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAVZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAABegABAAAAAAAAACgAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA1mlwcnAAAAC3aXBjbwAAAHhodmNDAQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQArQgEBA3AAAAMAkAAAAwAAAwAeoBAgYWW6kkprm4CGgwIAAAMAMgAAAwACEGIAAQAHRAHBcrAiQAAAABNjb2xybmNseAABAA0ABoAAAAAUaXNwZQAAAAAAAACAAAAAYAAAABBwaXhpAAAAAAMICAgAAAAXaXBtYQAAAAAAAAABAAEEgQIDBAAAADBtZGF0AAAAJCgBrwY4Wvz9N/md7///yvXeh/vYOKrxCY+7ydWrzbp7lA68MA==',
  avif: 'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAgAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAACAAAAAYAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAAobWRhdAoGGBm/32gCMhYSAAAAFAAEAcV4pv9td+TdoOl/q+ng',
}
const asset = (bytes: Buffer, mimeType: string) => ({ mimeType, size: BigInt(bytes.length),
  open: async (start: bigint, end: bigint) => Readable.from([bytes.subarray(Number(start), Number(end)+1)]) })
for (const [type, base64] of Object.entries(fixtures)) test(`${type}: plain SDR converts, extra items and high depth fail closed`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'compression-heif-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const input = join(dir, 'input'), output = join(dir, 'compressed')
  const bytes = Buffer.from(base64, 'base64')
  await writeFile(input, bytes)
  const signal = AbortSignal.timeout(15000)
  assert.equal(await compressImage(input, { output, signal }), 'encoded')
  const webp = await readFile(output)
  const { info, data } = await sharp(webp).raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual([info.width, info.height], [128,96])
  assert.ok(data[0] > 240 && data[1] < 10)
  const verify = (source: Buffer) => validate({
    source: asset(source, 'image/' + type), output: asset(webp, 'image/webp'),
    expectedHash: createHash('sha256').update(webp).digest('hex'), signal,
  })
  await verify(bytes)
  for (const [tag, offset, value] of [['pixi', 9, 10], ['iinf', 9, 2], ['colr', 11, 16]] as const) {
    const altered = Buffer.from(bytes)
    altered[altered.indexOf(tag) + offset] = value
    await writeFile(input, altered)
    assert.equal(await compressImage(input, { output, signal }), 'unsupported')
    await assert.rejects(verify(altered))
  }
})
