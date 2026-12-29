import type { VerifiedOutput, VerifiedOutputOptions } from './verified-output.js'
import type { workerRecoveryPolicy } from '../../config/recovery.js'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import type { Asset } from '../compression/validate.js'
import { identifyRecoveryCandidate } from './presentation.js'
import type { RecoveryCoverage } from './coverage.js'
import { prepareRecoveryArtifact } from './artifacts.js'
import { finishRecoveryJob, updateRecoveryJob, type RecoveryClaim, type RecoveryPublicationFence } from './job.js'
import { openRecoveryGeneration } from './provider-source.js'
import { RecoverySourceError, stageVerifiedRecoverySource } from './staged-source.js'
import { RemoteCapacityError } from './remote-capacity-error.js'

const emptyBytes = 0n
const marginBytes = 1_073_741_824n
const stagedCopies = 3n
const retryDelayMs = 60_000
const progressIntervalMs = 2000

type Presentation = { kind: 'NORMAL' | 'REPAIRED'; mime: string } |
  { kind: 'PARTIAL'; mime: 'image/gif'; coverage: RecoveryCoverage } |
  { kind: 'NOT_MEDIA' | 'UNAVAILABLE'; reason: string } | { kind: 'UNCHANGED' }
export type RenderPresentation = (asset: Asset, options: VerifiedOutputOptions & {
  recovery?: { format: string; detectedKind: string; inputDigest: string }
}) => Promise<Presentation>

type Execution = {
  claim: RecoveryClaim; root: string; signal: AbortSignal; render: RenderPresentation
  policy?: ReturnType<typeof workerRecoveryPolicy>
  openGeneration?: typeof openRecoveryGeneration
  authorizePublication?: RecoveryPublicationFence
}

function finish(options: Execution, result: Parameters<typeof finishRecoveryJob>[1]) {
  return finishRecoveryJob(options.claim, { ...result, authorize: options.authorizePublication })
}

async function report({ claim, signal }: Execution, progress: Parameters<typeof updateRecoveryJob>[1]) {
  signal.throwIfAborted()
  const updated = await updateRecoveryJob(claim, { ...progress, progressTotalBytes: claim.job.sourceBytes })
  if (!updated) throw new RecoverySourceError('SOURCE_CHANGED')
}

type Generation = Awaited<ReturnType<typeof openRecoveryGeneration>>
async function stageForRecovery(options: Execution, { source, destination }: { source: Generation; destination: string }) {
  const { claim, root, signal } = options
  const fs = await statfs(root, { bigint: true })
  if (fs.bavail * fs.bsize < claim.job.sourceBytes * stagedCopies + marginBytes) {
    await finish(options, { kind: 'capacity', reasonCode: 'INSUFFICIENT_SCRATCH', delayMs: retryDelayMs })
    return null
  }
  await report(options, { stage: 'READING_SOURCE', progressBytes: emptyBytes })
  let nextProgress = Date.now() + progressIntervalMs
  return await stageVerifiedRecoverySource(source.asset, {
    destination, digest: claim.job.sourceSha256 ?? '', signal, onReceived(progressBytes) {
      if (Date.now() < nextProgress) return
      nextProgress = Date.now() + progressIntervalMs
      return report(options, { stage: 'READING_SOURCE', progressBytes })
    },
  })
}

async function publish(options: Execution, { result, output, source, proof }: { result: Presentation; output: string; source: Generation; proof?: VerifiedOutput }) {
  const { root, signal } = options
  if (result.kind === 'UNCHANGED' || 'reason' in result) {
    await source.recheck()
    signal.throwIfAborted()
    if ('reason' in result) await finish(options, { kind: 'terminal', outcome: result.kind, reasonCode: result.reason })
    else await finish(options, { kind: 'terminal', outcome: 'NORMAL' })
    return
  }
  if (proof === undefined) throw new Error('Missing verification proof')
  await report(options, { stage: 'PUBLISHING' })
  const artifact = await prepareRecoveryArtifact({ root, source: createReadStream(output), maxBytes: proof.bytes, signal })
  if (artifact.digest !== proof.digest || artifact.outputBytes !== proof.bytes) throw new Error('Verified artifact changed')
  await source.recheck()
  signal.throwIfAborted()
  await finish(options, { kind: 'terminal', outcome: result.kind, outputMime: result.mime,
    artifactKey: artifact.artifactKey, outputBytes: artifact.outputBytes, outputDigest: artifact.digest,
    coverage: result.kind === 'PARTIAL' ? result.coverage : undefined })
}

async function deferDisabledProfile(options: Execution, { allowed, source, format, detectedKind, reasonCode }: {
  allowed: boolean; source: Generation; format: string; detectedKind: string
  reasonCode: 'RECOVERY_PROFILE_DISABLED' | 'RECOVERY_PARTIAL_GIF_DISABLED'
}) {
  if (allowed) return false
  await source.recheck()
  options.signal.throwIfAborted()
  await finish(options, { kind: 'profile', reasonCode, detectedFormat: format, detectedKind })
  return true
}

async function runIfPermitted(options: Execution, { asset, source, output }: { asset: Asset; source: Generation; output: string }) {
  const identity = await identifyRecoveryCandidate(asset, options.signal)
  if (!identity.attempt) {
    await report(options, { stage: 'IDENTIFYING', detectedKind: identity.detectedKind, detectedFormat: identity.format })
    await publish(options, { result: { kind: identity.outcome, reason: identity.reason }, output, source })
    return
  }
  await renderIdentified(options, { asset, source, output, identity })
}

async function renderIdentified(options: Execution, { asset, source, output, identity }: { asset: Asset; source: Generation; output: string; identity: { format: string; detectedKind: string } }) {
  const { render, signal, policy } = options
  if (await deferDisabledProfile(options, { allowed: policy?.profiles.has(identity.format) ?? true,
    source, format: identity.format, detectedKind: identity.detectedKind, reasonCode: 'RECOVERY_PROFILE_DISABLED' })) return
  await report(options, { stage: 'RECOVERING', progressBytes: asset.size, detectedKind: identity.detectedKind, detectedFormat: identity.format })
  const verification: { proof?: VerifiedOutput } = {}
  const result = await render(asset, { output, signal,
    recovery: { format: identity.format, detectedKind: identity.detectedKind, inputDigest: options.claim.job.sourceSha256 ?? '' },
    onVerified(proof) { verification.proof = proof } })
  signal.throwIfAborted()
  if (result.kind === 'PARTIAL' && await deferDisabledProfile(options, { allowed: policy?.partialGif ?? true,
    source, format: identity.format, detectedKind: identity.detectedKind, reasonCode: 'RECOVERY_PARTIAL_GIF_DISABLED' })) return
  await publish(options, { result, output, source, proof: verification.proof })
}

async function inspectAndPublish(options: Execution, directory: string) {
  const { claim, signal } = options
  await report(options, { stage: 'IDENTIFYING', progressBytes: emptyBytes })
  const source = await (options.openGeneration ?? openRecoveryGeneration)(claim, signal)
  const output = join(directory, 'candidate')
  if (source.conditional) {
    const candidate = await identifyRecoveryCandidate(source.asset, signal)
    if (!candidate.attempt) {
      await report(options, { stage: 'IDENTIFYING', detectedKind: candidate.detectedKind, detectedFormat: candidate.format })
      await publish(options, { result: { kind: candidate.outcome, reason: candidate.reason }, output, source })
      return
    }
    if (await deferDisabledProfile(options, { allowed: options.policy?.profiles.has(candidate.format) ?? true,
      source, format: candidate.format, detectedKind: candidate.detectedKind, reasonCode: 'RECOVERY_PROFILE_DISABLED' })) return
  }
  const asset = await stageForRecovery(options, { source, destination: join(directory, 'source') })
  if (asset !== null) await runIfPermitted(options, { asset, source, output })
}

export async function executeRecoveryJob(options: Execution): Promise<void> {
  const { root, signal } = options
  let directory: string | undefined
  try {
    signal.throwIfAborted()
    directory = await mkdtemp(join(root, '.workspace-'))
    await inspectAndPublish(options, directory)
  } catch (error) {
    if (signal.aborted) return
    if (error instanceof RemoteCapacityError) {
      await finish(options, { kind: 'capacity', reasonCode: 'REMOTE_CAPACITY', delayMs: retryDelayMs })
      return
    }
    if (error instanceof RecoverySourceError && error.code === 'SOURCE_CHANGED') {
      await finish(options, { kind: 'terminal', outcome: 'UNAVAILABLE', reasonCode: error.code })
      return
    }
    await finish(options, { kind: 'retry', reasonCode: 'RECOVERY_WORK_UNAVAILABLE', delayMs: retryDelayMs })
  } finally {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  }
}
