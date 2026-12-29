import type { BigIntStats } from 'node:fs'
import { verifyRecoveryArtifact } from './artifacts.js'

const maxProofs = 128
const proofLifetimeMs = 300_000
const maxConcurrentHashes = 2
const proofTimeoutMs = 120_000
const proofs = new Map<string, number>()
let hashing = 0

type Verification = Parameters<typeof verifyRecoveryArtifact>[0]
function fingerprint(stat: BigIntStats, digest: string): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode, digest].join(':')
}

function cached(stamp: string) {
  const expires = proofs.get(stamp)
  if (expires !== undefined && expires > Date.now()) return true
  proofs.delete(stamp)
  return false
}

export async function checkArtifactIntegrity(input: Verification): Promise<'verified' | 'invalid' | 'busy'> {
  const before = await input.handle.stat({ bigint: true })
  if (before.size !== input.expectedBytes || input.signal.aborted) return 'invalid'
  const stamp = fingerprint(before, input.expectedDigest)
  if (cached(stamp)) return 'verified'
  if (hashing >= maxConcurrentHashes) return 'busy'
  hashing += 1
  try {
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(proofTimeoutMs)])
    if (!await verifyRecoveryArtifact({ ...input, signal })) return 'invalid'
    const after = await input.handle.stat({ bigint: true })
    if (signal.aborted || fingerprint(after, input.expectedDigest) !== stamp) return 'invalid'
    if (proofs.size >= maxProofs) {
      const oldest = proofs.keys().next().value
      if (oldest !== undefined) proofs.delete(oldest)
    }
    proofs.set(stamp, Date.now() + proofLifetimeMs)
    return 'verified'
  } finally {
    hashing -= 1
  }
}
