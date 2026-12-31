import type { CompressionObject, Prisma } from '@prisma/client'
import { createHash } from 'node:crypto'
import { workerTransaction } from '../workers/runtime.js'
import { lockWorker, parseStoredTasks } from './auth.js'
import { reviewPeriod } from './policy.js'
import { current, conflict, inspectSource, inspectOutput, outputPin, sameOutputPin, type Job, type ObjectInfo } from './provider.js'
import { staged, completedDigest, leaseWhere, hasValue } from './transfer.js'

type Proof = { sourceDigest: string; outputDigest: string; normalized: boolean; repaired: boolean; partialFrames?: number; credentialHash: string }

type ValidationFingerprintInput = Pick<Job, 'id' | 'userId' | 'workerId' | 'sourceVersion' | 'partialFrames' |
  'sourceEtag' | 'objectId' | 'outputBytes' | 'sha256' | 'outputMime'> & { file: Pick<Job['file'], 'contentSha256'> }

export function validationFingerprint(job: ValidationFingerprintInput, outputEtag: string) {
  return createHash('sha256').update(JSON.stringify([job.id, job.userId, job.workerId, job.sourceVersion, job.partialFrames,
    job.file.contentSha256, job.sourceEtag, job.objectId, outputEtag, job.outputBytes?.toString(), job.sha256, job.outputMime])).digest('hex')
}

async function authorizeProof(tx: Prisma.TransactionClient, { workerId, job, proof }: { workerId: string; job: Job; proof: Proof }) {
  if (!await lockWorker(tx, { id: workerId, userId: job.userId })) conflict()
  const worker = await tx.registeredWorker.findFirst({ where: { id: workerId, userId: job.userId, credentialHash: proof.credentialHash,
    status: 'active', user: { status: 'active' } }, select: { compressionGrants: true } })
  if (!worker || !parseStoredTasks(worker.compressionGrants).includes(job.task)) conflict()
}

function providerTime(modifiedMs?: number) {
  return modifiedMs === undefined ? null : new Date(modifiedMs)
}

function assertProofDigests(options: { job: Job; row: CompressionObject; proof: Proof }) {
  const { job, row, proof } = options
  if (completedDigest(job, row) !== proof.outputDigest || job.file.contentSha256 !== proof.sourceDigest ||
    job.file.pendingSha256 !== null || job.status !== 'leased' || !hasValue(job.workerId)) conflict()
  if (proof.partialFrames !== undefined) conflict()
}

function matchesHandoff(options: { output: ObjectInfo; pin: string; bytes: bigint; digest: string }) {
  const { output, pin, bytes, digest } = options
  // WHY: The journal pin (written at multipart completion) and the live HEAD
  // WHY: may disagree only by a strong->"" flip. Accept either form when
  // WHY: size, modified and digest bind the same generation; persist the
  // WHY: live canonical pin so later HEADs that flip still match.
  return outputPin(output, digest) === pin ||
    sameOutputPin({ pin, info: output, expected: { digest, size: bytes, knownModifiedMs: output.modifiedMs } })
}

function assertHandoff(options: { job: Job; row: CompressionObject; original: ObjectInfo; output: ObjectInfo; proof: Proof }) {
  const { job, row, original, output, proof } = options
  const pin = row.etag
  if (original.etag !== job.sourceEtag || pin === null || pin === '' ||
    !matchesHandoff({ output, pin, bytes: row.bytes, digest: proof.outputDigest }) ||
    output.size !== job.outputBytes) conflict()
}

export async function handoffValidated(job: Job, proof: Proof) {
  current(job)
  const row = await staged(job)
  assertProofDigests({ job, row, proof })
  const partialFrames = null
  const workerId = job.workerId as string
  const original = await inspectSource(job)
  const output = await inspectOutput(job)
  assertHandoff({ job, row, original, output, proof })
  const outputModifiedAt = providerTime(output.modifiedMs)
  const journalEtag = row.etag as string
  await workerTransaction(async tx => {
    await authorizeProof(tx, { workerId, job, proof })
    const changed = await tx.compressionJob.updateMany({ where: { ...leaseWhere(job), sourceVersion: job.sourceVersion, sha256: proof.outputDigest,
      file: { userId: job.userId, status: 'active', deletedAt: null, providerFileId: original.id, contentSha256: proof.sourceDigest,
        pendingSha256: null, connectedAccount: { userId: job.userId, status: 'connected' } } },
      data: { status: 'review', mode: job.mode === 'replace-v2' ? 'replace-v2' : 'review',
        completedAt: null, normalized: proof.normalized,
        partialFrames, workerProof: validationFingerprint({ ...job, partialFrames }, output.etag), processingFinishedAt: new Date(), leaseHash: null,
        leaseExpiresAt: null, outputEtag: output.etag, outputModifiedAt,
        expiresAt: new Date(Date.now() + reviewPeriod) } })
    if (!changed.count) conflict()
    const saved = await tx.compressionObject.updateMany({ where: { id: row.id, state: 'uploading', session: row.session, etag: journalEtag },
      data: { state: 'staged', session: null, etag: output.etag } })
    if (!saved.count) conflict()
  })
}
