import type { Prisma } from '@prisma/client'
import { createHash } from 'node:crypto'
import { requestQuotaRefresh } from '../s3/quota-holds.js'
import { workerTransaction } from '../workers/runtime.js'
import { lockWorker, parseStoredTasks } from './auth.js'
import { reviewPeriod } from './policy.js'
import { current, conflict, inspectSource, inspectOutput, type Job } from './provider.js'
import { staged, completedDigest, leaseWhere, hasValue } from './transfer.js'

type Proof = { sourceDigest: string; outputDigest: string; normalized: boolean; repaired: boolean; partialFrames?: number; credentialHash: string }

export function validationFingerprint(job: Job, outputEtag: string) {
  return createHash('sha256').update(JSON.stringify([job.id, job.userId, job.workerId, job.sourceVersion, job.partialFrames,
    job.file.contentSha256, job.sourceEtag, job.objectId, outputEtag, job.outputBytes?.toString(), job.sha256, job.outputMime])).digest('hex')
}

function retainDerivative(job: Job, proof: Proof) {
  return proof.repaired || job.mode === 'replace'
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

export async function handoffValidated(job: Job, proof: Proof) {
  current(job)
  const row = await staged(job)
  if (completedDigest(job, row) !== proof.outputDigest || job.file.contentSha256 !== proof.sourceDigest ||
    job.file.pendingSha256 !== null || job.status !== 'leased' || !hasValue(job.workerId)) conflict()
  const partialFrames = proof.partialFrames ?? null
  const retain = retainDerivative(job, proof)
  const workerId = job.workerId
  const original = await inspectSource(job)
  const output = await inspectOutput(job)
  if (original.etag !== job.sourceEtag || row.etag !== output.etag || output.size !== job.outputBytes) conflict()
  const outputModifiedAt = providerTime(output.modifiedMs)
  await workerTransaction(async tx => {
    await authorizeProof(tx, { workerId, job, proof })
    const changed = await tx.compressionJob.updateMany({ where: { ...leaseWhere(job), sourceVersion: job.sourceVersion, sha256: proof.outputDigest,
      file: { userId: job.userId, status: 'active', deletedAt: null, providerFileId: original.id, contentSha256: proof.sourceDigest,
        pendingSha256: null, connectedAccount: { userId: job.userId, status: 'connected' } } },
      data: { status: retain ? 'completed' : 'review', mode: retain ? 'derivative' : job.mode,
        completedAt: retain ? new Date() : null, normalized: proof.normalized,
        partialFrames, workerProof: validationFingerprint({ ...job, partialFrames }, output.etag), processingFinishedAt: new Date(), leaseHash: null,
        leaseExpiresAt: null, outputEtag: output.etag, outputModifiedAt,
        expiresAt: retain ? null : new Date(Date.now() + reviewPeriod) } })
    if (!changed.count) conflict()
    const saved = await tx.compressionObject.updateMany({ where: { id: row.id, state: 'uploading', session: row.session, etag: output.etag },
      data: { state: retain ? 'retained' : 'staged', session: null } })
    if (!saved.count) conflict()
    if (retain) {
      const charged = await tx.storageAccount.updateMany({
        where: { connectedAccountId: row.accountId },
        data: { usedBytes: { increment: output.size }, availableBytes: { decrement: output.size } },
      })
      if (!charged.count) conflict()
      await requestQuotaRefresh(tx, row.accountId)
    }
  })
}
