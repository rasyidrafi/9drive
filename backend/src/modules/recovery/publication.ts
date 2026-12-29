import type { MediaRecoveryJob } from '@prisma/client'
import { verifiedGifCoverage, type RecoveryCoverage } from './coverage.js'

export const artifactPattern = /^[a-f0-9]{64}$/
const supportedMime = new Set(['image/gif', 'image/webp', 'image/png', 'image/jpeg', 'video/mp4'])
const maxOutputBytes = 17_179_869_184n
const empty = 0n

type Row = Pick<MediaRecoveryJob, 'artifactKey' | 'outputDigest' | 'outputBytes' | 'outputMime' | 'outcome' | 'coverageSummary'>
export type RecoveryPublication = {
  artifactKey: string
  outputMime: string
  outputBytes: bigint
  outputDigest: string
  outcome: 'NORMAL' | 'REPAIRED' | 'PARTIAL'
  coverage?: RecoveryCoverage
}

function availableOutput(row: Row) {
  const { artifactKey, outputMime, outputBytes, outputDigest } = row
  if (artifactKey === null || !artifactPattern.test(artifactKey) || outputMime === null || !supportedMime.has(outputMime) ||
    outputDigest === null || !artifactPattern.test(outputDigest) || outputBytes === null || outputBytes <= empty || outputBytes > maxOutputBytes) return undefined
  return { artifactKey, outputMime, outputBytes, outputDigest }
}

export function recoveryPublication(row: Row): RecoveryPublication | undefined {
  const output = availableOutput(row)
  if (output === undefined) return undefined
  const { outcome } = row
  if (outcome === 'NORMAL' || outcome === 'REPAIRED') return { ...output, outcome }
  if (outcome !== 'PARTIAL' || output.outputMime !== 'image/gif') return undefined
  const coverage = verifiedGifCoverage(row.coverageSummary)
  return coverage === undefined ? undefined : { ...output, outcome, coverage }
}
