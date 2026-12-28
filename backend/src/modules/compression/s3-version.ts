import { createHash } from 'node:crypto'
import { Writable } from 'node:stream'
import { threeArgumentCallback } from '../../utils/positional-callback.js'
import type { ObjectInfo, StorageContext } from './provider.js'
import { transfer } from './validate-io.js'
import * as s3 from './s3.js'

export type ExpectedVersion = { etag: string | null; size: bigint | null; sha256?: string | null }
const digestTimeoutMs = 1_800_000

const emptyBytes = 0n

function sameObject(info: ObjectInfo, { after, etag }: { after: ObjectInfo | null; etag: string }) {
  return after !== null && after.size === info.size && after.mimeType === info.mimeType &&
    after.modifiedMs === info.modifiedMs && (after.etag === info.etag || after.etag === etag)
}

// WHY: Some gateways lose the quoted content ETag when their metadata cache expires.
function matchesDigest(expected: ExpectedVersion, sha256: string) {
  if (expected.sha256 != null) return sha256 === expected.sha256
  return expected.etag !== '""'
}

export async function recoverS3Version(file: StorageContext, { info, expected }: {
  info: ObjectInfo; expected: ExpectedVersion
}) {
  const { etag, size } = expected
  if (etag === null || (etag !== '""' && !/^"[a-f0-9]{32}"$/.test(etag)) || size !== info.size || size <= emptyBytes) return info
  const verifiedSha256 = await verifyBytes(file, { ...info, etag })
  if (verifiedSha256 === null || !matchesDigest(expected, verifiedSha256)) return info
  const after = await s3.inspect(file, info.id)
  if (!sameObject(info, { after, etag })) return info
  return { ...info, observedEtag: info.etag, verifiedSha256, etag, checksum: info.checksum === info.etag ? etag : info.checksum }
}

async function verifyBytes(file: StorageContext, info: ObjectInfo) {
  const { size, etag } = info
  const md5 = createHash('md5')
  const dest = new Writable({ write: threeArgumentCallback(([chunk, , done]: [Buffer, BufferEncoding, () => void]) => {
    md5.update(chunk)
    done()
  }) })
  const verifiedSha256 = await transfer({ size, mimeType: info.mimeType,
    open: (start, end) => s3.read(file, { id: info.id, etag, start, end }),
  }, { dest, signal: AbortSignal.timeout(digestTimeoutMs) })
  return etag === '""' || `"${md5.digest('hex')}"` === etag ? verifiedSha256 : null
}
