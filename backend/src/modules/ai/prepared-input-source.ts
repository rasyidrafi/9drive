import { createHash } from 'node:crypto'
import { provider } from '../compression/provider.js'
import { inspectVersion } from '../renditions/source.js'
import type { SourceFile } from '../renditions/source-provider.js'
import { sourcePin } from '../s3/source-condition.js'

const PROOF_MS = 8_000

export async function preparedSourceProof(file: SourceFile, signal: AbortSignal) {
  const info = await inspectVersion(file, { store: provider(file), total: file.sizeBytes, length: file.sizeBytes,
    signal: AbortSignal.any([signal, AbortSignal.timeout(PROOF_MS)]) })
  const pin = sourcePin(info, { digest: file.contentSha256 })
  return createHash('sha256').update(JSON.stringify([pin, info.versionId ?? null, file.contentSha256])).digest('hex')
}
